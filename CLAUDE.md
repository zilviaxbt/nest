# CLAUDE.md — working on Nest

> **Resuming after 2026-10-08? START HERE.** Read
> [docs/HANDOFF-2026-10-08.md](docs/HANDOFF-2026-10-08.md) **first** (on the
> `staging` branch; `master` lags far behind). The owner paused the desk
> session and may resume on another machine, where Claude's memory does not
> exist, so the file carries:
> - the standing owner rules: merges, release tags, secrets, Dwellir, dump window;
> - the live topology and the public-RPC failover (#103);
> - PRs #118/#119: replay pricing b1' and the b2 revaluation, with deadlines ≈10-20/10-30;
> - the calendar and the owner-ask list.
>
> The desk session's memory and scratch files are on the box in
> `~/claude-handoff-20261008/`.
>
> **Resuming after 2026-10-01?** Read
> [docs/HANDOFF-2026-10-01.md](docs/HANDOFF-2026-10-01.md) **first** — the
> node's two execution stalls traced to SSD resets in the host's storage pool
> (node stopped pending relocation + a Sept 24 restore), the owner's ruling
> that Dwellir is no longer a fallback (DEX indexer temporarily on the public
> RPC, explorer paused), PRs #49–#62 and their merge order, and the post-sync
> audit that is owed.
>
> **Resuming after 2026-09-03?** Read
> [docs/HANDOFF-2026-09-03.md](docs/HANDOFF-2026-09-03.md) **first** — the
> 08-31 incident (traffic wave + two daily disk-contention windows), the
> fixes shipped as PRs #30–#38 (Nestfolio, the pair-read cache, lag gates on
> every deferrable writer incl. the cross-pipeline ExplorerLagGate, the
> deadlock sort), the current runtime state (no temporary knobs left; un-park
> draining 428 ranges under the gates), and the owner decision list.
>
> **Resuming after 2026-08-25?** Read
> [docs/HANDOFF-2026-08-25.md](docs/HANDOFF-2026-08-25.md) **first** — it
> carries the full session state: mandate #5 complete, the five owner-found
> bug fixes, the capacity ceiling that BLOCKS un-parking the 1,542 parked
> gaps and the reseed, the ready-to-run node-box move (awaiting one
> approval), and the DigitalOcean frontend track. The gap/reseed laws from
> [docs/HANDOFF-2026-08-24.md](docs/HANDOFF-2026-08-24.md) §1 still stand. [docs/HANDOFF-2026-08-23.md](docs/HANDOFF-2026-08-23.md) is the
> previous session (Top Traders board live; a FABRICATED demo row is still
> pinned at #1 and must be removed before launch).
> [docs/HANDOFF-2026-08-22.md](docs/HANDOFF-2026-08-22.md) still has the machine
> topology and git flow.

Nest is a production DexScreener-style analytics platform for **Robinhood
Chain** (Arbitrum Nitro L2, chainId 4663, ~10 blocks/sec). Read
[docs/HANDOFF.md](docs/HANDOFF.md) for the full map (its top override box wins
over older sections) and [docs/AURORA.md](docs/AURORA.md) for the UI
constitution.

## Architecture in one breath

Two apps. Repo root = Next.js 15 web app (App Router, React 19, Tailwind,
viem). `backend/` = separate Node service (Express + ethers) that indexes the
chain itself over JSON-RPC and owns every number the UI renders. Postgres
holds both datasets (DEX + explorer) in the `nest` database; SQLite remains
only as a rollback path. Redis backs sessions/chat/rate limits.

Seams that must never leak:
- The **browser talks only to `app/api/*`** (the BFF). Never to the backend,
  the DB, or vendor APIs directly.
- Backend DB access goes **only through repositories**
  (`backend/src/database/repositories/`); the raw handle never escapes.
- The web app reaches the backend via server-only `NEST_API_URL`.
- Server-only secrets (e.g. `UNISWAP_API_KEY`) must never become `NEXT_PUBLIC_`.

## Commands

```bash
npm run dev / build / lint / test        # web app (vitest, eslint)
cd backend && npm run dev                # all three roles (indexer/explorer/api)
cd backend && npm run typecheck && npm test
```

Backend runs as three PM2 processes in production (`NEST_ROLE` = indexer |
explorer | api; `ecosystem.config.cjs`). Deploy = `npm run build` then
`pm2 restart <role>`. Restarts are cheap: long jobs are checkpointed.

## Conventions

- **The owner makes design/product decisions personally.** Visual changes,
  theme tokens, page copy, fee logic: propose, don't decide. Decisions get
  logged in docs/AURORA.md at their site of effect ("owner ruling" entries).
- Commit messages are prose sentences describing intent, not
  conventional-commit prefixes.
- Background jobs that touch the DB or RPC must consult the DEX live-lag gate
  (`backend/src/indexer/dexLivePriority.ts` — sticky hysteresis: pause >500
  behind, resume ≤350 since 2026-09-23). The live tail always wins.
- Money paths (`swap/`, `lib/liquidity/`) get extra review; `lib/liquidity`
  has NOT had the security review `swap/` has.

## Gotchas that have bitten before

- `backend/.env` is gitignored and holds real credentials; recreate from
  `.env.example` on a new box.
- DEX meta lives in **Postgres `dex_meta`** since 2026-08-16 — not SQLite.
  Runbooks that say otherwise are stale.
- The box is disk-I/O-bound (SATA until the NVMe upgrade): avoid adding
  steady-state write churn; batch writes; never add an ungated backfill.
- A `tokens` row can have a 32KB symbol — index/query `upper(left(symbol, 32))`.
- The ETH/USD reference pool must be depth-ranked **and liveness-gated** —
  a deep dead pool once moved the rate 23%.
- `data/` (chat/guild/social JSON) is live user content, gitignored, and not
  multi-instance safe.
