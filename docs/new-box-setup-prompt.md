# Prompt: provision the Nest production box

Hand this whole file to the agent doing the server build. It is written to be
pasted as-is. Everything in it was verified against the repo on 2026-08-10;
where a claim is a measurement, the source doc is named. RPC/cutover facts
(§5, §6) refreshed 2026-08-12, the night the archive-node cutover went live.

---

You are provisioning a self-hosted server to run **Nest**, a crypto trading
platform (Next.js frontend + Node backend + Postgres) that indexes Robinhood
Chain. The repo is already written and running on the owner's Windows
workstation; your job is to stand up the Linux box it will move to, and to
leave it in a state where the owner can SSH in from Cursor and keep working.

## The hardware you are given

Self-hosted rack servers in a private location (not a datacenter). Storage is
**SATA SSD, not NVMe** — this is a real constraint that changes one Postgres
setting (see §4). No managed power; assume a UPS may or may not exist and
raise it if it does not (see §7).

## 1. Read these first — they are authoritative

In the repo, in this order:

- `docs/production-deploy.md` — the process model and RPC budget shares.
- `docs/nest-storage-and-perf-audit.md` — measured storage numbers and the
  owner decisions that are still open. **Read §"Owner decisions" before you
  size any disk.**
- `docker-compose.yml` — the Postgres/Redis service definitions and the
  sizing rationale in its comments.
- `backend/ecosystem.config.cjs` — the real PM2 process definitions.

**Two references in `docs/production-deploy.md` are stale — do not chase
them.** It mentions `deploy/systemd/nest-*.service` and a root-level
`ecosystem.config.cjs`; neither exists. The PM2 config that DOES exist is
`backend/ecosystem.config.cjs`. If you use systemd instead of PM2, you are
writing those unit files from scratch, not copying them. Fix the doc while
you are there.

## 2. THE BLOCKER: decide retention before you size the disk

Do not skip this. Measured 2026-08-08, not estimated:

- Database size today: **~402 GB**
- Growth: **71–77 GB/day** (~2.2 TB/month)
- On the current box that was **~9 days of runway**

A full disk stops Postgres writing, which stops ingestion, which stops the
product. From the audit, steady-state sizes by retention window:

| window | steady state |
|---|---|
| 7 days | ~500 GB |
| 14 days | ~1 TB |
| 30 days | ~2.1 TB |

`logs` alone is **half** of all growth (186 GiB, 31 KB/block). The audit notes
its only user-visible consumer after the NFT backfill is one card on the
transaction page, so a shorter window for `logs` specifically buys half the
savings for a fraction of the product cost.

**Ask the owner for the retention window before buying/allocating storage.**
If they have not decided, provision for 30 days (~2.5–3 TB usable) so the
decision stays open — under-provisioning forces a second migration in weeks.
There is no retention/pruning implemented for the explorer tables yet; if the
answer is "keep everything," say plainly that this needs a bigger volume AND
scheduled pruning work, and that neither exists today.

## 3. Machine spec

- **OS: Ubuntu 24.04 LTS.** The stack is Linux-shaped and this is the
  best-supported target for Node, Postgres and Docker.
- **CPU: 8+ cores.** Three backend roles run as separate processes plus
  Postgres; none is individually CPU-bound.
- **RAM: as much as the chassis allows, 64 GB+ strongly preferred.** This is
  the single highest-value spec on SATA storage: every cache miss costs more
  than it would on NVMe, so keeping pages resident is the cheapest
  compensation. Current config assumes ~32 GB (`shared_buffers=8GB`,
  `effective_cache_size=24GB`); if you provision more, raise both
  proportionally (`shared_buffers` ≈ 25% of RAM, `effective_cache_size` ≈ 60–75%).
- **Disk: SATA SSD per §2 for capacity.** If multiple drives: **RAID 10, never
  RAID 5/6** — parity write penalty is punishing on a write-heavy ingest
  workload. If a single NVMe can be added later, put the Postgres WAL on it
  (sequential writes, off the random-read path) — highest value per pound.

## 4. Postgres tuning — one REQUIRED change for SATA

`docker-compose.yml` sets `random_page_cost=1.1` with a comment saying
"NVMe". **On SATA SSD this is wrong and must become 1.5–2.0.** That constant
tells the planner how much dearer a random read is than a sequential one; on
NVMe they are nearly equal, on SATA they are not. Left at 1.1 the planner
over-prefers index scans and nested loops where a sequential scan or hash join
would win, which on a 400 GB database is the difference between a 1-second and
a 60-second query.

Leave `effective_io_concurrency=200` as-is — fine for SATA.

Everything else in that file was tuned against the real dataset after a
severe incident (`shared_buffers` had been 512 MB against a 374 GB database;
the explorer indexer sat frozen at 0 blocks/sec and single inserts took 347
seconds). **Do not "simplify" those settings.** Read the comments before
touching any of them.

## 5. What actually runs

**Three backend processes, never one.** `NEST_ROLE=all` under production load
is explicitly forbidden — a single event loop cannot keep up with the block
head while also serving the API.

| Role | Does | RPC share |
|---|---|---|
| `indexer` | DEX poller, candles, pairs, launches | 0.34 |
| `explorer` | Core block indexer, relationships, address backfill | 0.62 |
| `api` | REST + explorer read API | 0.04 |

Those shares must sum to ~1.0. The roles do NOT coordinate at runtime, so
over-allocating means they collectively exceed the RPC provider's rate limit
and trip 429 storms. There is no runtime guard on this. Post-cutover,
`RPC_MAX_RPS=0` in the live `.env` is DELIBERATE, not a mistake to fix: the
self-hosted node is unpaced and governed by `RPC_MAX_CONCURRENCY` alone. The
shares still matter — they split the concurrency cap across roles, and they
split the paced budget of the fallback endpoint (§6).

Use PM2 with `backend/ecosystem.config.cjs` (it defines `nest-indexer`,
`nest-explorer`, `nest-api` with per-role memory ceilings), or write systemd
units. Either way the processes must survive reboot (`pm2 save && pm2 startup`).

Also required: **Postgres** and **Redis** (see `docker-compose.yml`), and the
**Next.js frontend**. Node **>= 18.17** (`backend/package.json` engines);
install Node 20 LTS or 22 LTS.

Build before starting: `cd backend && npm ci && npm run build` (compiles to
`dist/`, which the PM2 config runs).

## 6. Secrets — will not arrive via git

`backend/.env` is **not** in the repo and holds the RPC endpoint keys. The
owner must copy it across by hand. `backend/.env.example` documents every
variable including a large `ALERTS_*` block. Do not invent values for
anything under "REQUIRED"; ask.

Two that matter for correctness, not just config:

- `WRAPPED_NATIVE_ADDRESS` — the process refuses to start without it, by
  design. Unset, every WETH-as-token0 pool records buys as sells. Do not
  work around this.
- `RPC_URL` — since 2026-08-12, production runs on the self-hosted Nitro
  archive node. The old hold is RELEASED; the release terms and ramp
  conditions live in `infra/robinhood-nitro/RELEASE-2026-08-12.md` (read it
  before changing anything RPC-shaped — the host requires notice before new
  load sources). The node itself is NOT on this box — it runs at the hosting
  provider and is managed from `infra/robinhood-nitro/`.

  **The trap for this box:** the live `.env` has
  `RPC_URL=http://10.203.77.1:8547`, which only exists inside a WireGuard
  tunnel, and the current tunnel is a /30 with exactly one client slot (the
  owner's Windows PC, 10.203.77.2). A verbatim-copied `.env` therefore has
  an unreachable primary until the host allocates a WireGuard peer for the
  new box — coordinate that with the owner BEFORE first boot. Until the
  tunnel exists, set `RPC_URL` to the paid endpoint you will find in
  `RPC_FALLBACK_URL`, and restore its paced-primary settings
  (`RPC_MAX_RPS=98`, `RPC_MAX_CONCURRENCY=180`, `RPC_MONTHLY_CAP=25000000`).
  Do NOT leave the tunnel address in place and let the failover breaker
  quietly serve everything from the fallback — it would work, and it would
  bury a misconfiguration inside a permanent "RPC FALLBACK MODE" alert.
  Also: never test the tunnel with ping — ICMP is blocked on it by design;
  RPC answers while ping fails.

There is also an automatic-failover block (`RPC_FALLBACK_URL` and the
`RPC_FAILOVER_*` knobs, documented inline in `.env.example`). As of
2026-08-12 the live `backend/.env` HAS it armed: fallback = the paid archive
endpoint with its own paced budget (`RPC_FALLBACK_MAX_RPS=98`,
`RPC_FALLBACK_MAX_CONCURRENCY=180`), per the release condition that the paid
plan stays on retainer. Copying `backend/.env` verbatim preserves that. Do
not half-configure it — a fallback without its own paced budget will trip
429s on the endpoint it is supposed to rescue. When any role is serving from
the fallback, the ops dashboard (`:9090`) raises a warn-level
"RPC FALLBACK MODE" health alert; a healthy steady state shows none.

## 7. Security and power — this is not a datacenter

- SSH keys only. Disable root login and password auth.
- Firewall: expose **22/80/443 only**. Postgres (5432), Redis (6379), the
  backend API (4000) and the ops dashboard (9090) must NOT be reachable from
  the internet. The backend's own API auth gate is **open by default** when
  `API_AUTH_TOKEN` is unset — so the firewall is the real boundary. Either set
  that token or keep the port private; say which you did.
- Ops dashboard binds `127.0.0.1:9090`; reach it by SSH tunnel
  (`ssh -L 9090:localhost:9090 user@box`), do not expose it.
- **Raise a UPS if there isn't one.** Postgres runs `synchronous_commit=off`,
  which the compose file itself flags as not production-ready: on power loss
  the last fraction of a second of committed transactions is gone. Harmless
  for the indexer (it resumes from a watermark), real data loss for user
  profiles, alerts and chat. Flag the tradeoff to the owner rather than
  flipping it silently — turning it on costs ingest throughput.

## 8. The owner works from Cursor over SSH

This is a requirement, not a nice-to-have. When you are done they must be able
to open the project folder on the box via Cursor Remote-SSH and keep
developing while everything runs. Make sure the repo lives somewhere their
user can write to, the git remote works from the box, and their SSH key is
installed for the non-root user.

## 9. Report back with

1. Final specs (cores, RAM, usable disk, RAID level) and the retention window
   the owner chose.
2. The `random_page_cost` value you set, and any memory settings you scaled.
3. Which process manager you used, and proof all three roles survive a reboot.
4. Whether a UPS exists and what you did about `synchronous_commit`.
5. Whether `API_AUTH_TOKEN` is set or the port is firewalled, explicitly.
6. Anything in the docs you found stale (start with the two in §1) — fix it,
   do not just report it.

Do not migrate the existing 402 GB database until the owner has confirmed the
retention decision; on a fresh box the schema applies itself on first boot and
the indexer cold-starts from the chain head, which may be what they want
anyway. Ask.
