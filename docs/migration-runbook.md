# Migration Runbook — laptop → HostDudes box

Execution-grade sequence, written 2026-08-19. Companion to
`new-box-setup-prompt.md` (provisioning requirements). The key design fact
that shapes everything: **ingest is watermark-driven**, so the database can
be dumped live — the box's indexers resume from the dump's watermarks and
catch up from the archive node automatically. No freeze window, no dual-write
phase, no lost data.

## Preconditions (all must hold before starting)

- [ ] Box disk resized: **1 TB minimum** (requested 2026-08-19; blocks everything)
- [ ] SSH works: `ssh dev@<BOX>` with the owner's key (Cursor connecting is proof)
- [ ] From the box, the archive node answers: `curl -s -X POST <NODE_RPC> -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'`
      — Roxy says WireGuard plumbing is pre-installed; VERIFY the tunnel IPs on
      the box (`sudo wg show`) — they may differ from the laptop's 10.203.77.x.
      If the node is not reachable, set RPC_URL to the Dwellir fallback value
      temporarily and migrate anyway; flip to the node when the tunnel is sorted.
- [ ] Laptop prod healthy (dashboards green) — never migrate from a sick source.

## Phase 0 — box preparation (~30 min, safe to do before the disk resize lands)

```bash
# as dev on the box
sudo apt update && sudo apt install -y postgresql-client
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs
sudo npm i -g pm2
git clone <REPO_URL> ~/nest && cd ~/nest/backend && npm ci && npm run build
cd ~/nest && npm ci   # frontend deps
```

Postgres + Redis via the repo's compose file — with two amendments learned in
production (add to the box's compose override):
- `shm_size: 1gb` on the postgres service (the 64 MB default crashes parallel
  workers under load — 2026-08-13 incident)
- Revisit `random_page_cost` per the storage the box actually has (1.1 only if
  NVMe; 1.5–2.0 on SATA — see new-box-setup-prompt §4)
- Keep `synchronous_commit=off` initially (matches current durability posture;
  revisit per new-box-setup-prompt §7 once a UPS story is known)

```bash
cd ~/nest && docker compose up -d   # then verify: docker exec <pg> pg_isready
```

## Phase 1 — database transfer (hours; laptop keeps serving throughout)

Stream it — no intermediate file on either disk:

```bash
# from the laptop (Git Bash), single pipe, resumable only by rerunning:
docker exec nest-pg pg_dump -U nest -d nest -Fc -Z 3 \
  | ssh dev@<BOX> "docker exec -i <box-pg> pg_restore -U nest -d nest --no-owner --clean --if-exists"
```

- Expect several hours for ~300–500 GB logical; run overnight if convenient.
- The dump is a consistent snapshot at its start time T0. Everything after T0
  self-heals in Phase 3 (watermark catch-up).
- Sanity after restore: row counts on the big five tables vs the laptop, and
  `SELECT value FROM dex_meta WHERE key='lastProcessedBlock'` present.

## Phase 2 — configuration

Copy `backend/.env` to the box, then edit ON THE BOX:
- `RPC_URL`: the node's address as reachable FROM THE BOX (verify Phase-0 check;
  may be identical `http://10.203.77.1:8547`, may differ)
- `RPC_FALLBACK_URL` + budgets: keep exactly as-is (Dwellir on retainer)
- `EXPLORER_MAX_LAG_BLOCKS=25000` / `EXPLORER_BACKFILL_BLOCKS=5000`: keep —
  the boot tripwire enforces the safe relationship now
- `MONITOR_HOST=127.0.0.1`: keep (reach the ops dashboard via
  `ssh -L 9090:localhost:9090 dev@<BOX>`)
- Ports per new-box-setup-prompt §7: firewall exposes 22/80/443 ONLY
- Web `.env.local`: server-side RPC may point at the node only if reachable
  from the box; `NEXT_PUBLIC_RPC_URL` NEVER changes (it goes to user wallets)

## Phase 3 — first boot + catch-up

PM2, not tsx-watch (prod on the box must not restart on file edits):

```bash
cd ~/nest/backend && pm2 start ecosystem.config.cjs   # nest-indexer, nest-explorer, nest-api
pm2 save && pm2 startup   # survive reboots
cd ~/nest && pm2 start "npm run start" --name nest-web   # or the repo's frontend prod command
```

Verify (same standards as always):
1. Boot log: effective-config line, `RPC failover armed`, three roles running,
   `dex_meta` present (NO migration line should fire — the restore carried it;
   if `[dex-meta-migration]` runs, the restore missed dex_meta — investigate).
2. The tripwire didn't throw; the pruner armed with retentionDays 7.
3. **Ingestion outcome**: `explorer:ingest:blocks_flushed` climbing (the
   counter, not the watermark), DEX blocksPerMin > 0.
4. Catch-up: both pipelines converge on head (the gap since T0 replays
   automatically; expect minutes-to-hours depending on dump duration —
  the box's disk should make this far faster than the laptop ever was).
5. War Room: node primary, Dwellir on retainer, all thresholds green.

## Phase 4 — cutover (the only moment users could notice; aim for quiet hours)

1. Confirm box fully caught up + healthy for ≥1 hour.
2. Point public traffic at the box (whatever fronts the web app — DNS / their
   proxy; coordinate the 80/443 ingress detail with HostDudes — OPEN ITEM).
3. Stop the laptop's roles + frontend. **Do not delete anything.**
4. Watch the box's dashboards through one full hour of live traffic.

## Rollback (any point before laptop teardown)

The laptop remains a complete, untouched, working production system. Rollback
= start its launcher again and repoint traffic back. Data written on the box
after cutover stays on the box (watermark replay heals the laptop's gap the
same way if it ever must resume — same mechanism, other direction).

## Post-migration queue (in order)

1. Laptop retires to warm-standby for ≥1 week, then archive `nest.db` (55.7 GB)
   and reclaim the disk.
2. P2 work on real hardware: partition the big five tables (retention becomes
   `DROP PARTITION`), NUMERIC money columns, BYTEA hashes, parent-hash reorg
   watchdog, delete the SQLite dual-dialect layer (~2,500 LOC).
3. Raise retention from 7 days once partitioning lands and disk allows.
4. Dwellir decision: keep as fallback (recommended) or downgrade plan.
5. WireGuard re-addressing / tunnel hygiene with HostDudes.
