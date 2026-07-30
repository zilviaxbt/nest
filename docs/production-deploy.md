# Nest backend — production deployment

## Process model (required)

Run **three** processes sharing the same Postgres + SQLite files. Never use
`NEST_ROLE=all` under production load.

| Role | Responsibility | RPC share (live) |
|------|----------------|------------------|
| `indexer` | DEX poller, candles, pairs, launches | `RPC_BUDGET_SHARE_INDEXER=0.34` |
| `explorer` | CoreIndexer live + history backfill, relationships, address backfill | `RPC_BUDGET_SHARE_EXPLORER=0.62` |
| `api` | REST + explorer read API | `RPC_BUDGET_SHARE_API=0.04` |

These are the values actually in use (`backend/.env` and
`infra/robinhood-nitro/nest-cutover.env`), not a recipe — they were tuned by
watching the monitor dashboard, and an earlier revision of this table listed
0.20/0.70/0.10. They are pure tuning knobs, but they must sum to roughly 1.0:
the three roles do **not** coordinate at runtime, so over-allocating means they
collectively exceed the provider's rate limit and trip 429s. There is no runtime
guard on the sum.

### PM2

```bash
cd backend && npm ci && npm run build
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

### systemd

Copy `deploy/systemd/nest-*.service` to `/etc/systemd/system/`, put secrets in
`/etc/nest/backend.env`, then:

```bash
systemctl enable --now nest-indexer nest-explorer nest-api
```

## Dedicated RPC

Point `RPC_URL` at a **dedicated** endpoint — public RPCs will 429 under
explorer load.

### Preferred: self-hosted Nitro archive

Run a private Robinhood Chain archive node on a high-spec host (local NVMe,
64–128 GB RAM). See [`infra/robinhood-nitro/README.md`](../infra/robinhood-nitro/README.md).

1. Sync until `node infra/robinhood-nitro/scripts/verify-sync.mjs` exits 0.
2. Merge [`infra/robinhood-nitro/nest-cutover.env`](../infra/robinhood-nitro/nest-cutover.env)
   into `backend/.env` (`RPC_URL=http://127.0.0.1:8547`, `RPC_MONTHLY_CAP=0`,
   raised `RPC_MAX_RPS` / `RPC_MAX_CONCURRENCY`).
3. Keep a paid archive URL commented for 1–2 weeks as emergency fallback.
4. You still need cheap Ethereum L1 execution + beacon RPCs for Nitro itself.

### Paid archive (until self-hosted is ready)

Size the plan for:

- Live explorer ingest ≈ **~26M requests/month** at Robinhood's ~10 blk/s
  (one `eth_getBlock` per block), before DEX indexer or API reads.
- One-shot history backfill of N blocks ≈ N additional `getBlock` calls
  (`EXPLORER_HISTORY_BACKFILL_BLOCKS`).

Keep `EXPLORER_RECEIPT_BACKFILL_ENABLED=false` until you have headroom; receipts
roughly double explorer RPC.

## Cross-host monitoring token

When the Next.js app and the ops dashboard are on different hosts:

1. Set `MONITOR_HOST` to a reachable bind (or put the dashboard behind a reverse
   proxy / SSH tunnel).
2. Set a long random `MONITOR_INGEST_TOKEN` in the backend env.
3. Set the **same** value as `NEST_OPS_INGEST_TOKEN` in the web app env.

If both stay on loopback (`MONITOR_HOST=127.0.0.1`), the token may be left empty.

## API access control

`API_AUTH_TOKEN` (backend) is a shared secret every `/api` caller must send as
`x-nest-api-token`; `NEST_API_TOKEN` (web app) is the same value, attached to
every server-side fetch. Minimum 16 characters — the process refuses to start
with a shorter one. `GET /api/health` stays reachable without it so liveness
probes keep working; everything else, `/api/explorer/*` included, is gated.

**Unset means open**, deliberately: this surface is read-only public market data,
and a closed default would 401 every existing deployment the moment it upgraded.
Set it once :4000 is reachable beyond its own host — reaching the backend
directly otherwise routes around the rate limits and caches the web app puts in
front of it.

The gate narrows *who* reaches the API. It does not make `API_RATE_LIMIT_RPM`
correct: that counter is still per process, and real distributed limits still
belong at the reverse proxy (see [Rate limiting](#rate-limiting) below).

### Deploy order

1. Ship the web app with `NEST_API_TOKEN` set. It starts sending the header; the
   still-ungated backend ignores it.
2. Then set the same value as `API_AUTH_TOKEN` on the `api` role and restart it.

Backwards, the backend 401s every request from the app until the app catches up.
Reverse the order to turn the gate off: clear `API_AUTH_TOKEN` first.

`API_AUTH_ALLOW_LOOPBACK=true` exempts same-host callers, which is how to switch
the gate on without touching the web app at all: the Next.js server reaches
127.0.0.1 and is exempt, while anything arriving over the network must present
the secret. The exemption is judged from the socket peer (`127.0.0.0/8`, `::1`,
or the `::ffff:` mapped form) and never from a forwarded header such as
`x-forwarded-for`, so it cannot be spoofed remotely — but
**any reverse proxy on this host that forwards public traffic into :4000 hands
its callers the exemption**, since that traffic arrives from 127.0.0.1 too.
Leave it `false` in that setup and give the proxy the token instead.

Browsers cannot attach a server-side secret, so origins named in
`API_CORS_ORIGINS` get 401s once the token is set; the backend warns about that
combination at boot.

This repository has **no** GitHub-style secret scanning, so a token committed by
mistake will not be caught automatically. Keep both values in the deployment
environment (`/etc/nest/backend.env`, the web app's env) and out of tracked files.

## Rate limiting

Set `API_RATE_LIMIT_RPM` (e.g. `120`) on the api role, **or** enforce limits at
the reverse proxy. With multiple API workers the effective app-level cap is
`API_RATE_LIMIT_RPM × apiWorkers`.

## History backfill knob

- `EXPLORER_HISTORY_BACKFILL_BLOCKS=3000000` — one-shot ~3M-block pass (recent-first).
- Raise later (e.g. to ~16800000) to continue toward genesis; the floor watermark
  (`explorerBackfillFloor`) resumes automatically.
- Set back to `0` after the pass if you want the worker to stay idle (completed
  floors also short-circuit on restart).
