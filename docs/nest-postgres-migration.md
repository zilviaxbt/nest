# Nest backend: SQLite → Postgres migration playbook

Status: **explorer tables on Postgres are live and validated**
(`EXPLORER_DB_BACKEND=postgres`, schema applied by `PgDatabase`, verified via
`backend/scripts/validate-explorer-pg.mjs`). Full DEX analytics migration off
SQLite remains **groundwork only** — see §0–§4. Do NOT start the DEX code
conversion piecemeal on `main`.

## 0. When to actually do this

Only when SQLite contention genuinely bites — sustained writer/reader lock
stalls, or the DB file/IO becomes the bottleneck under real concurrent load. As of
the latest scale-hardening pass (role-split processes, SQL-aggregated + cached
analytics, chunked pruner, materialized `token_balances`) SQLite is comfortably
ahead of load. Migrate for a *reason*, not preemptively. "Build lightly."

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
> Note: `schema.sql` has not yet been executed against a live Postgres (no Docker
> on the authoring machine). The first `docker compose up` is its validation step —
> the compose file auto-applies it on init, so a bad statement will surface there.
1. Bring up Postgres: `docker compose -f backend/db/postgres/docker-compose.yml up -d`
   (schema auto-applies on first init).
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
  reverting is: redeploy the SQLite branch pointing at the file. Keep the file until
  Postgres has run clean for a while.

## 7. Config to add

- `DATABASE_URL` (or discrete `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE`).
- Keep `NEST_ROLE` — with Postgres the API role can target a read replica URL.

## 8. Files that already respect the seam (low risk)

Everything outside the backend already goes through the REST API or the repository
interfaces — the web app never opens the DB file. So the blast radius is contained
to `backend/src/{database,indexers,services,api,monitoring}` + `Application.ts`.
