# Nest OLAP Seam — Where DuckDB Plugs In (Design Note, Not Built)

> Status: design note. **Nothing here is built yet** and no new dependency or service exists.
> This documents the exact points where an embedded OLAP engine would slot in, and the
> single condition that should trigger building it.

Nest's data/query layer is deliberately **SQLite-first, zero new services** (see the "Nest
lightweight data layer" plan). The hot/cold rolling window (raw `swaps` hot tier →
`candles` / `pair_hourly` cold rollups) plus on-demand multi-window pair stats and the
bubble-map aggregation cover the current serving needs on the row store. This note records
where an OLAP engine goes **when, and only when, a specific query is measurably too slow on
SQLite** — so the addition is a bounded plug-in, not a rearchitecture.

---

## 1. Why DuckDB (and never ClickHouse Cloud / dedicated analytics servers)

- **Embedded, in-process** — like SQLite: a single library, no server, no port, no ops, and
  **no recurring cost**. This is the hard constraint: the analytics path must not add a paid
  service or a machine to babysit.
- Column-store + vectorized execution makes large scans / group-bys (the workloads below)
  orders of magnitude faster than the SQLite row store, without changing how data is ingested.
- It can query the **same data** two ways, cheapest first:
  1. Read SQLite tables directly (DuckDB's `sqlite_scanner` attaches the existing `nest.db`).
  2. Read **Parquet exports** of cold aggregates (a periodic dump of `candles` / `pair_hourly`
     / cold `token_transfers`), so heavy scans never touch the live write path.

> Explicitly out of scope forever for the free path: ClickHouse Cloud, dedicated analytics
> VMs, or anything with a monthly bill. If a workload truly outgrows embedded DuckDB, that is
> a separate, deliberate infrastructure decision — not this seam.

---

## 2. Plug-in points (in priority order)

These are the three workloads that will hit the row store's limits first. Each is written
today against `IRepositories` / `ExplorerRepositories`, so the OLAP swap is confined to the
repository/service method — callers and API contracts do not change.

### 2a. Bubble-map graph building over large ranges
- **Today:** `ExplorerService.tokenBubbleMap()` → `TokenTransferRepository.topHolders()`
  (net balance = `SUM(in) - SUM(out)` per address, bounded by `LIMIT`) + per-holder
  `RelationshipRepository.outbound()` to find inter-holder edges.
- **Pressure:** for high-transfer tokens, exact holder balances and dense inter-holder edge
  discovery are large group-bys / self-joins — exactly what a column store is built for.
- **DuckDB slot:** replace the balance aggregation + edge discovery inside `topHolders` /
  the bubble-map builder with a DuckDB query over `token_transfers` (or its Parquet export).
  The `ExplorerGraphResponse` shape stays identical.

### 2b. Holder distributions
- **Today:** `ExplorerService.tokenHolders()` derives per-address balances the same way and
  caps with `LIMIT`; distribution buckets (top-10 share, gini-style concentration, holder
  count over time) are not computed because they need a full per-token scan.
- **DuckDB slot:** compute full holder distributions / concentration metrics with a single
  grouped scan; surface as new fields on the holders payload. No ingestion change.

### 2c. Long-window volume & historical stats
- **Today:** rolling windows are served from the hot tier + rollups:
  `AnalyticsService.pairStats()` (5m/1h/6h/24h on-demand from the pair's hot swaps) and
  `pair_hourly` for 24h. Windows **beyond** the retained hot/cold horizon (e.g. 7d / 30d /
  all-time volume, historical maker counts) have no cheap source.
- **DuckDB slot:** run long-window aggregations over Parquet exports of cold `candles` /
  `pair_hourly` (and archived `swaps` if retained), feeding new long-window fields into the
  existing DexScreener-shaped payloads.

---

## 3. Trigger condition (when to actually build it)

Build the DuckDB path **only when a specific query is measurably too slow on the row store** —
i.e. a real endpoint (bubble map, holders, or a long-window stat) exceeds its latency budget
under real data volume, confirmed by the existing API request metrics
(`MetricsService.recordApiRequest`). Until that happens:

- Phases 2–4 on SQLite (hot/cold window, multi-window rollups, bubble-map aggregation) are
  sufficient. Do **not** add DuckDB speculatively.
- The first candidate to cross the line will almost certainly be **2a (bubble map)** on the
  largest tokens, followed by **2b (holder distributions)**.

## 4. Boundaries that keep this a bounded change

- **Repository seam** (`IRepositories` / `ExplorerRepositories`): the OLAP engine is an
  implementation detail behind these interfaces. See the SEAM RULE note in
  [`backend/src/database/Database.ts`](../backend/src/database/Database.ts) — raw DB handles
  never escape the repository layer, so introducing DuckDB touches only repo/service internals.
- **Ingestion is untouched.** OLAP reads existing tables or their Parquet exports; it never
  becomes part of the write path. Full-block ingestion (`EXPLORER_CORE_INDEXER_ENABLED`),
  which is what populates `token_transfers` / `address_relationships` for 2a/2b, remains a
  separate track.
- **Same for the future Postgres flip.** DuckDB (analytics) and Postgres (row store) are
  independent, additive choices behind the same interfaces; neither forces the other.
