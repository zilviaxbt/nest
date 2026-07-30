# Nest backend: SQLite → Postgres migration playbook

Status: **DONE for both datasets.** This document is now a record of how the
migration was done and how to roll it back, not a plan to execute.

- Explorer tables: live on Postgres (`EXPLORER_DB_BACKEND=postgres`), schema from
  `backend/db/postgres/schema-explorer.sql` applied by `PgDatabase`, verified via
  `backend/scripts/validate-explorer-pg.mjs`.
- DEX analytics tables: **also live on Postgres** (`DEX_DB_BACKEND=postgres`,
  schema `schema-dex.sql`, wired to `createPgDexRepositories` in
  `Application.ts`). The sync→async repository conversion described in §1 has
  been completed.
- Still on SQLite by design: DEX **meta watermarks** (`PgDexRepositories` is
  deliberately handed the SQLite `Database` for `meta`) and the monitoring
  history tables. Explorer meta moved to a Postgres `meta` table.
- Rollback path: set either env var back to `sqlite`. The SQLite adapters
  (`SqliteDexAdapter`, `explorer/SqliteExplorerAdapter`) are maintained for this.
  See the watermark caveat in §6 before flipping either direction.

> An earlier revision of this file said DEX migration was "groundwork only" and
> instructed readers not to start it. That is obsolete — it is finished and
> switched on. If you are reading this to decide whether to migrate, you don't
> need to; check `backend/.env` for what is actually selected.

## 0. Why this was done

SQLite contention genuinely bit. The trigger was not theoretical: a 1.3 GB WAL
collapse and a `nest.db` that reached ~45 GB, plus writer/reader lock stalls
under concurrent role processes (see `docs/HANDOFF.md` §7b for the forensics).
The prior guidance here — migrate for a *reason*, not preemptively — held; the
reason arrived.

## 1. The one hard problem: sync → async

`better-sqlite3` is **synchronous** — every repository method returns a value
directly. `node-postgres` (`pg`) is **asynchronous** — every query returns a
`Promise`. There is no drop-in swap. The migration is fundamentally:

> Convert every `IRepositories` / `ExplorerRepositories` method to `async` (return
> `Promise<T>`), then `await` them at every call site (indexers, services, API,
> rollups, pruners), all the way up.

This is why it must land as one branch: a half-converted repo layer type-errors
everywhere and the app won't run. Budget it as a focused effort, not an aside.

## 2. Driver + connection choice

- Driver: `pg` (node-postgres) + `pg` `Pool`. Optionally `pg-cursor` for large
  streamed scans (holder/relationship aggregation) if we want to avoid buffering.
- One `Pool` in `Database` (replaces the `better-sqlite3` handle). Keep the SEAM
  RULE: the pool never escapes the repository layer.
- Role split still applies: the indexer role owns writes + `schema.sql`
  application; the API role is read-mostly. With Postgres you can go further and
  point the API role at a **read replica** later — a bonus the current WAL file
  can't offer.
- Types: `pg` returns `bigint` columns as strings by default. Either register a
  type parser (`pg.types.setTypeParser(20, Number)`) for the id/ts/block columns,
  or read them as strings — decide once, up front, to avoid subtle NaN bugs.

## 3. Idiom mapping (better-sqlite3 → pg)

| better-sqlite3 | Postgres / pg |
| --- | --- |
| `db.prepare(sql).get(args)` | `await pool.query(sql, params)` → `res.rows[0]` |
| `db.prepare(sql).all(args)` | `await pool.query(...)` → `res.rows` |
| `db.prepare(sql).run(args).changes` | `res.rowCount` from `await pool.query(...)` |
| `?` / `@named` params | `$1, $2, ...` positional params |
| `db.transaction(fn)` (sync) | `await client.query('BEGIN')` … `COMMIT` on a pooled `client`, `ROLLBACK` on throw |
| `INSERT OR IGNORE` | `INSERT ... ON CONFLICT DO NOTHING` |
| `INSERT ... ON CONFLICT(cols) DO UPDATE SET x = excluded.x` | identical syntax in PG |
| `PRAGMA journal_mode=WAL` etc. | none — remove; use pool + explicit tx |
| `CAST(x AS REAL)` | `CAST(x AS DOUBLE PRECISION)` |
| `INTEGER PRIMARY KEY AUTOINCREMENT` | `BIGINT GENERATED ALWAYS AS IDENTITY` |
| synchronous multi-row tx (`insertManyTx`) | batched multi-row `INSERT` or a single `BEGIN`/`COMMIT` with parameterized rows |

Gotchas specific to this codebase:
- `SwapRepository.pruneOlderThanChunk` and `TokenTransferRepository.backfillBalances`
  rely on cheap `LIMIT`/subquery deletes + `.changes`; map `.changes` → `rowCount`.
- `token_balances` incremental upsert in `insertManyTx` must stay inside the same
  transaction as the transfer insert (atomicity) — use one pooled client + tx.
- Any code reading `res.changes` / `.lastInsertRowid` must move to `rowCount` /
  `RETURNING id`.

## 4. Ordered checklist (do on a branch)

Repositories to convert (each: methods → `async`, params → `$n`, tx → client):

Core (`backend/src/database/repositories/`):
- [ ] `MetaRepository.ts`
- [ ] `TokenRepository.ts`
- [ ] `PairRepository.ts`
- [ ] `SwapRepository.ts`
- [ ] `LaunchRepository.ts`
- [ ] `CandleRepository.ts`
- [ ] `PairHourlyRepository.ts`
- [ ] `TokenListingRepository.ts`

Explorer (`backend/src/database/repositories/explorer/`):
- [ ] `BlockRepository.ts`
- [ ] `TransactionRepository.ts`
- [ ] `LogRepository.ts`
- [ ] `TokenTransferRepository.ts` (incl. `backfillBalances`, balance upsert, `holderCount`)
- [ ] `NativeTransferRepository.ts`
- [ ] `ContractCreationRepository.ts`
- [ ] `RelationshipRepository.ts`
- [ ] `AddressRepository.ts`
- [ ] `LabelRepository.ts`

Then, in dependency order:
- [ ] `interfaces/IRepositories.ts` — change every signature to `Promise<...>`.
- [ ] `database/Database.ts` — replace `better-sqlite3` handle with `pg.Pool`;
      apply `schema.sql`; drop PRAGMAs; keep the `migrate` option semantics.
- [ ] `database/repositories/index.ts` + `explorer/index.ts` — factory wiring.
- [ ] Services: `AnalyticsService`, `ExplorerService`, `LabelService`,
      rollups (`CandleRollupService`, `VolumeRollupService`), `TokenListingService`,
      `SwapPruner`, and the monitoring writers — `await` all repo calls.
- [ ] Indexers: `CoreIndexer`, `RelationshipAggregator`, `ReceiptEnricher`,
      poller/backfillers, `pair/liquidity/swap/launch` indexers.
- [ ] API: `ApiServer` / route handlers — already async; just `await` repo calls.
- [ ] `Application.ts` — the one-time `token_balances` backfill call becomes `await`.
- [ ] Delete `better-sqlite3` from `package.json`; add `pg` (+ `@types/pg`).
- [ ] `npm run typecheck` must be green before running anything.

## 5. Data copy (one-time)

Independent of the code conversion; can be built/run separately.

> **Which compose file — this matters.** Two exist and they are not
> interchangeable:
> - **`docker-compose.yml` at the repo root** is the live one: container
>   `nest-pg` on **port 5432** plus Redis, and it is what
>   `backend/scripts/ensure-infra.mjs` starts and what the URLs in `backend/.env`
>   point at. Schemas are applied idempotently by `PgDatabase` at boot from
>   `schema-dex.sql` / `schema-explorer.sql`.
> - `backend/db/postgres/docker-compose.yml` is the earlier standalone one:
>   container `nest-postgres` on **port 5433**, auto-applying the legacy
>   `schema.sql`. Bringing this one up gives you a second Postgres on a different
>   port that nothing reads, and `schema.sql` is an unwired full-schema snapshot
>   superseded by the two split files.
>
> Use the root compose: `docker compose up -d`.

1. Bring up Postgres: `docker compose up -d` from the repo root.
2. Table-by-table ETL: for each table, stream rows from the SQLite file
   (`better-sqlite3` readonly) and bulk-insert into Postgres (`pg` `COPY` via
   `pg-copy-streams` is fastest; parameterized batched `INSERT` is simpler).
   Copy in FK-free order (there are no cross-table FKs, so any order works).
3. Copy `meta` last-or-first; it carries watermarks (`explorer:*`, backfill flags)
   so the indexer resumes instead of re-backfilling.
4. Validate row counts per table (SQLite `COUNT(*)` == Postgres `COUNT(*)`), and
   spot-check `token_balances` top holders vs. a legacy scan (parity check already
   used during the materialization work).

## 6. Cutover + rollback

- Cutover: point `DATABASE_URL` at Postgres, deploy the converted branch, start the
  indexer role first (owns schema + resumes from copied `meta` watermarks), then the
  API role. Watch the monitor dashboard for lag/errors.
- Rollback: the SQLite `.db` file is untouched by the copy (readonly source), so
  reverting is: set `DEX_DB_BACKEND` / `EXPLORER_DB_BACKEND` back to `sqlite`.
  Keep the file until Postgres has run clean for a while.
- **Watermark caveat, both directions.** DEX meta watermarks live in SQLite even
  while DEX data lives in Postgres, and explorer meta lives in Postgres. So
  flipping a backend does *not* move the watermark that decides where ingestion
  resumes. Flipping DEX `sqlite` → `postgres` against an empty Postgres store
  while the SQLite watermark still says "caught up to block N" leaves the new
  store permanently empty for everything below N — you must clear the DEX meta
  watermark keys in SQLite to force a re-seed. There is no automated guard;
  `.env.example` mentions it only in a comment. Check this before flipping either
  env var in either direction.

## 7. Config to add

- `DATABASE_URL` (or discrete `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE`).
- Keep `NEST_ROLE` — with Postgres the API role can target a read replica URL.

## 8. Files that already respect the seam (low risk)

Everything outside the backend already goes through the REST API or the repository
interfaces — the web app never opens the DB file. So the blast radius is contained
to `backend/src/{database,indexers,services,api,monitoring}` + `Application.ts`.
