# Runbook — moving the DEX indexer onto the Nitro node box

Status: READY, blocked only on SSH access into the node VM. Written 2026-08-24.
Context: the two-box rearrangement (memory: hosting-split-plan / box-capacity-ceiling).
Node VM confirmed 8 vCPU / 32 GiB, ~7 cores + 15 GiB spare, Nitro healthy.

## Why (one paragraph)

The current box runs the chain node's RPC consumer (the DEX indexer), Postgres,
the explorer, the API, and (until the DO droplet lands) the web app on one
saturated machine. The DEX indexer is latency-critical toward the NODE (it
reads the chain thousands of times a minute) and batch-tolerant toward the
DATABASE (writes flush in batches). Moving it next to the node makes its hot
path localhost and frees a full core plus its I/O on the DB box. The launch
receipts p50 (~96s at writing) is the public before/after meter.

## Prerequisites (owner)

- [ ] `dev` user + SSH key inside the node VM, reachable from the WG net.
- [ ] ~10 GB free disk inside the VM confirmed (repo + build + logs).
- [ ] Node.js 20+ and PM2 installed in the VM (or nvm; match the DB box).

## Steps (attended, ~1 hour, reversible at every point)

1. **Prepare the DB box side** (no downtime):
   - Postgres in Docker: publish 5432 to the WG interface only, and add a
     `pg_hba.conf` line for the node VM's WG address (md5). Reload.
   - Firewall: allow 5432 from the node VM's WG IP only. NEVER 0.0.0.0.
   - Create a low-privilege check: `psql` from the node VM must connect
     before anything else proceeds.
2. **Stage the code on the node VM** (no downtime):
   - Clone the bare repo (same box/main flow), `npm ci`, `npm run build` in
     backend/. Copy `backend/.env` from the DB box (scp), then EDIT:
     - `RPC_URL=http://127.0.0.1:<node-rpc-port>` (localhost now!)
     - Postgres connection vars point at the DB box's WG address.
     - `NEST_ROLE=indexer`.
   - Dry-run check WITHOUT starting ingest: `node dist/index.js --check`
     equivalent — or start it briefly and watch it connect to both PG and RPC,
     then stop it. (The schema apply is idempotent and advisory-locked.)
3. **Cutover** (ingest pause of ~1–2 minutes; the gap replayer heals it):
   - On the DB box: `pm2 stop nest-indexer && pm2 save`.
   - On the node VM: `pm2 start ecosystem.config.cjs --only nest-indexer && pm2 save`.
   - Watch: live tail catches up; `behind` should now stay low with RPC local.
4. **Verify** (the receipts are the instrument):
   - `/api/launchpad-status` → `detection.p50Sec` over the next hour. Expect a
     visible drop from ~96s once the tail stops sawtoothing.
   - Gap minting rate (ingest_gaps by hour) should fall toward zero.
   - No new gaps parked; explorer/api untouched.
5. **Aftercare on the DB box** (same maintenance window or later):
   - Raise Postgres `shared_buffers` (it stops sharing RAM with the indexer)
     and add `pg_stat_statements` to `shared_preload_libraries` — one restart
     covers both (the health-check follow-ups).
   - Update `~/deploy-backend.sh`: indexer deploys now target the node VM
     (ssh hop), explorer/api deploys stay local. Keep the shared flock story
     coherent — two boxes, two locks, one per box.

## Rollback

`pm2 stop` on the node VM, `pm2 start nest-indexer` on the DB box. The .env
there is untouched; the gap replayer covers the pause. Nothing is deleted on
either side until the move has survived a week.

## Standing rules that still apply

- Long jobs on EITHER box: `setsid` (the HostDudes hypervisor reboot history).
- The live tail always wins: lag-gated jobs keep their gates.
- backend/.env never enters git; scp + edit only.
