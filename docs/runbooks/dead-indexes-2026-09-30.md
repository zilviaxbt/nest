# Runbook — dead indexes on the box's Postgres (evidence of 2026-09-30)

Status: PROPOSAL, nothing executed. Evidence gathered read-only against the
live `nest-pg` (PostgreSQL 16.15) on 2026-09-30 20:29-20:51Z. The rollback
definitions in §5 were fetched from `pg_indexes` on the box the same day.

> **Revised 2026-10-02: both swap_archive indexes now have a live consumer.**
> The V4SwapReconciler (indexer role, on by default with v4 ingestion;
> branch `fix/v4-swap-reconcile`) reads `swapArchive.keysInBlockRange` once
> per sweep chunk as its "already rolled up" dedupe:
> - **`idx_swap_archive_pair_ts`** (§2 #1) serves the pool-filtered refill
>   read (`pair = ANY(...) AND ts BETWEEN ... AND block BETWEEN ...`). It
>   moves from the DROP list to **KEEP**.
> - **`idx_swap_archive_block_logi`** (§2 #3) serves every unfiltered sweep
>   chunk (`block BETWEEN ...`, index-only). It is no longer a dormant-job
>   index and is withdrawn from §4.
>
> Review evidence (PGlite `EXPLAIN ANALYZE` over the real `schema-dex.sql`, 2M
> synthetic rows; not run on the box): one 100k-block, 32-pool refill chunk
> takes 1.7 ms through pair_ts (153 rows, 247 buffers). Without pair_ts it
> becomes 87.5 ms through block_logi (500,000 rows read, 499,866 discarded,
> 9,265 buffers). Without block_logi too, every chunk becomes a sequential
> scan of the whole archive (53 GB / 237M rows on the box). The lag gates
> cannot interrupt a query that is already running. The zero scans in §1
> predate the consumer.
>
> `PgDexRepositories.test.ts` ("the two indexes these reads ride on stay
> defined") pins both definitions in `schema-dex.sql` and in the SQLite mirror,
> so deleting either line fails CI. `schema-dex.sql` deliberately carries no
> consumer comment: any edit to that file, comments included, changes the DEX
> store fingerprint and forces a full DDL pass on every role (§3 step 1). Add
> the comment with the next real change to that file.

Bottom line: 10 plain indexes totalling **17.8 GB** have no reader anywhere in
`backend/src` and zero scans in 27.6 days of stats. Dropping them is safe once
the schema files stop describing them (§3, step 1 — the order is
load-bearing: boot DDL is fingerprint-gated, so definitions left in place
would not bite at the next restart but at the next unrelated schema change,
silently). Two more (16 GB + 3 GB) need an owner decision (§4).
Everything else with zero scans is a PK, a unique key, a live or dormant job's
index or a tiny table, and stays.

## 1. How long the zeros have been observed

| Fact | Evidence |
|---|---|
| `pg_stat_database.stats_reset` (nest) | NULL — never explicitly reset; `pg_stat_get_db_stat_reset_time(oid)` also NULL |
| Effective counter start | **2026-09-03 06:15:03Z** — `pg_stat_bgwriter`, `pg_stat_wal`, `pg_stat_archiver` and `pg_stat_io` all carry `stats_reset = 2026-09-03 06:15:03.854`, and `docker logs nest-pg` has exactly one crash recovery: `2026-09-03 06:15:03 LOG: database system was not properly shut down; automatic recovery in progress`. PG 15+ discards every cumulative stat on crash recovery, stamps the fixed-amount views and recreates per-relation rows at zero. |
| 09-20 23:26Z reboot | Did **not** reset anything: `23:17:21 checkpoint starting: shutdown immediate`, `23:17:28 database system is shut down`, `23:26:34 database system was shut down at 2026-09-20 23:17:23 UTC` — stats file written and restored. |
| Window | 27.6 days (09-03 06:15Z → 09-30 20:35Z). Live chain-following inside it: 09-03→09-15 and 09-22→09-25 01:15Z (~14.5 d). Node frozen 09-15→09-22 and 09-25 01:15Z→now. Many `last_idx_scan` stamps cluster at 09-25 01:14-01:19Z = the moment ingestion stopped. Gap replay, listings walk, API, alerts and pruner ran throughout. |
| Corroboration | `pg_stat_statements` (installed, 4,928/5,000 entries, own reset = 2026-09-03 06:15:03Z) has no entry for the statement shape behind any DROP candidate; PG16 `last_idx_scan` = never for all of them. |
| Caveat | Pre-launch traffic: wallet/NFT/address-page indexes show 3-13 scans on 2-12 GB indexes (owner clicks). Zero scans alone were therefore NOT treated as sufficient; every DROP below also has code-path evidence. The investigator's sample-key probe added 1 scan to `idx_trader_leaderboard_pnl` (was 0 at 20:35Z). |
| Totals | 115 user indexes = **490 GB** of the 867 GB DB. `idx_scan = 0`: **28 indexes / 62 GB**; of those **22 plain** (not PK, not unique, no constraint) / **57.3 GB**. The 08-13 audit's `idx_logs_address_block` no longer exists (pg_class count 0). |

## 2. Evidence table — every index with idx_scan = 0

Size = `pg_relation_size`, live. Code paths are in `backend/src` unless
stated. "Planner" = `EXPLAIN` (no execution) on a real key chose that index.

| # | Index | Table (heap, live rows, churn in window) | Definition | Size | Constraint | Code path / consumer | Verdict |
|---|---|---|---|---|---|---|---|
| 1 | idx_swap_archive_pair_ts | swap_archive (53 GB, 237M, append-only: 118.2M ins, 0 del) | (pair, ts DESC) | **15.76 GB** | none | **Live consumer since 2026-10-02:** `PgSwapArchiveRepository.keysInBlockRange` with a pool filter, called by V4SwapReconciler on every pool-filtered refill chunk (see the revision note at the top). `byPair` (PgDexRepositories.ts:2223-2229 at ce3fd19, wired only through SqliteDexAdapter.ts:153) is still dead code with no service/API caller and may be deleted, but the index stays. | **KEEP** (live consumer; was DROP) |
| 2 | idx_swaps_recipient_ts | swaps (53 GB, 139M; 118.2M ins, 83.8M del) | (recipient, ts) | 8.57 GB | none | `recentByWallet` :649-661 ← AnalyticsService.ts:1486-1488 cold-start fallback only (archive empty AND no cursor). Planner would use it. | OWNER DECISION (§4) |
| 3 | idx_swap_archive_block_logi | swap_archive | (block, log_index) | 7.82 GB | none | **Live, always-on consumer since 2026-10-02:** `PgSwapArchiveRepository.keysInBlockRange` without a filter, called by V4SwapReconciler on every unfiltered sweep chunk (full sweep and every trailing pass). Also the reseed keyset `WHERE (block, log_index) > ($1,$2) ORDER BY block, log_index` (scripts/seed-trader-pnl.mjs:213-217) and `MAX(block)` (:277); the script recreates it CONCURRENTLY if absent (:105-115). The reseed has been disabled since 08-24 (`~/.reseed-disabled` present). | **KEEP** (live consumer + reseed) |
| 4 | idx_swaps_sender_ts | swaps | (sender, ts) | 7.37 GB | none | same as #2 | OWNER DECISION (§4) |
| 5 | idx_nt_from_block | native_transfers (1.7 GB, 2.1M; 55.3M ins, 72.6M del → index ≈95% bloat) | (from_addr, block_number DESC) | 5.91 GB | none | `PgNativeTransferRepository.byAddress` PgExplorerRepositories.ts:1473-1481 — no service caller (ExplorerService.ts uses transactions.byAddress :514 and tokenTransfers.byAddress :527; nativeTransfers.* callers are byTx :394, count, byBlockRange, prune). Planner would use it. | **DROP** (+ delete byAddress) |
| 6 | idx_nt_to_block | native_transfers | (to_addr, block_number DESC) | 5.03 GB | none | same as #5 | **DROP** |
| 7 | idx_nft_tr_token | nft_transfers (12 GB, 48.6M, no deletes) | (contract, token_id) | 3.94 GB | none | No query filters nft_transfers by (contract, token_id); token history is nft_sales via idx_nft_sales_token_ts (:2430). | **DROP** |
| 8 | idx_pair_trader_vol | pair_trader_stats (2.1 GB, 11.6M; 51.4M upd) | (pair, (buy_volume_usd+sell_volume_usd) DESC) | 3.08 GB | none | Top traders per pair :1824-1838 ← AnalyticsService.topTraders :1519 ← ApiServer.ts:517. Planner uses it. Never requested in 27.6 d. | KEEP (feature) / option in §4 |
| 9 | idx_nft_sales_buyer_ts | nft_sales (6.6 GB, 22M) | (buyer, ts DESC) | 1.13 GB | none | No query filters by buyer. | **DROP** |
| 10 | idx_nft_sales_seller_ts | nft_sales | (seller, ts DESC) | 740 MB | none | No query filters by seller. | **DROP** |
| 11 | idx_nft_tr_to | nft_transfers | (to_addr) | 569 MB | none | No query. | **DROP** |
| 12 | idx_nft_tr_from | nft_transfers | (from_addr) | 467 MB | none | No query. | **DROP** |
| 13 | idx_tx_unenriched | transactions | (block_number DESC) WHERE gas_used IS NULL | 411 MB (partial) | none | Receipt backfill: `blocksMissingReceipts` :611, exact pending count :605 (EXPLORER_RECEIPT_BACKFILL_ENABLED); warroom receiptsMissing = 0 now. | KEEP (dormant job) |
| 14 | idx_trader_leaderboard_pnl | trader_leaderboard (584 MB heap for 225,741 rows; 644M upd) | (realized_pnl DESC) | 402 MB (~5 MB live) | none | Board read :2084-2087 `ORDER BY realized_pnl DESC LIMIT`; planner uses it; API result is cached so the SQL rarely runs. (1 scan now = the probe.) | KEEP, REINDEX CONCURRENTLY |
| 15 | idx_token_listings_liquidity | token_listings (856 MB for 126k rows; 76.7M upd) | (liquidity_usd DESC) | 317 MB (~3 MB live) | none | Screener sort=liquidity :1687-1696 (ranking path); planner uses it; volume twin has 1,137 scans → sort never requested. | KEEP, REINDEX CONCURRENTLY |
| 16 | idx_nft1155_tr_token | nft_1155_transfers | (contract, token_id) | 28 MB | none | No query. | **DROP** |
| 17 | idx_cc_creator | contract_creations | (creator) | 11 MB | none | `byCreator` :1573-1578 has no service caller. | **DROP** (+ delete byCreator) |
| 18 | idx_labels_address | entity_labels (5 rows) | (address) | 16 kB | none | Redundant prefix of unique idx_labels_addr_name_src (204 scans). | **DROP** |
| 19 | idx_alert_rules_owner_created | alert_rules (5 rows) | (owner, created_at DESC) | 16 kB | none | listByOwner :332; seq scan wins at 5 rows. | KEEP |
| 20 | idx_alert_notifications_rule_id | alert_notifications (500 rows) | (rule_id) | 16 kB | none | FK alert_notifications.rule_id → alert_rules ON DELETE CASCADE support. | KEEP |
| 21 | idx_alert_notifications_owner_unread | alert_notifications | (owner) WHERE NOT read | 16 kB | none | unread count :524. | KEEP |
| 22 | idx_nft_tba_token | nft_tba_accounts (0 rows) | (token_contract, token_id) | 8 kB | none | empty table | KEEP (nothing to gain) |
| 23 | idx_blocks_hash | blocks (13 GB, 42.5M) | UNIQUE (hash) | 4.93 GB | unique (no constraint row) | block-by-hash `SELECT * FROM blocks WHERE hash=$1` :403; uniqueness invariant. Unbloated (blocks never pruned). | KEEP (never droppable) |
| 24 | idx_nft_listings_pk | nft_listings (0 rows) | UNIQUE (venue, source_addr, contract, COALESCE(token_id,'*')) | 8 kB | unique | upsert key | KEEP |
| 25 | entity_labels_pkey | entity_labels | PK (id) | 16 kB | PRIMARY KEY | — | never droppable |
| 26 | nft_tba_accounts_pkey | nft_tba_accounts | PK (account) | 8 kB | PRIMARY KEY | — | never droppable |
| 27 | nft_1155_tokens_pkey | nft_1155_tokens | PK (contract, token_id) | 8 kB | PRIMARY KEY | — | never droppable |
| 28 | alert_contacts_pkey | alert_contacts | PK (owner, channel, destination) | 8 kB | PRIMARY KEY | — | never droppable |

### 2.1 Tiny idx_scan relative to size (27.6 d) — all KEEP

| Index | Size | idx_scan | last scan (UTC) | Consumer |
|---|---|---|---|---|
| idx_swaps_pair_ts (pair, ts) | 13.65 GB | 509 | 2026-09-22 21:14 | pair trade feed `swaps WHERE pair` — core page, low pre-launch traffic |
| idx_swap_archive_trader_ts (trader, ts DESC) | 12.52 GB | 3 | 2026-09-14 17:04 | wallet history byTrader :2216, byTraderOnPairs :2243 (comment: rides this index) |
| idx_token_balances_wallet (address, balance DESC) | 10.88 GB | 12 | 2026-09-20 22:21 | wallet holdings |
| idx_rel_src (src, tx_count DESC) / idx_rel_dst | 4.30 / 3.30 GB | 8 / 13 | 2026-09-20 21:02 | wallet counterparties |
| idx_nft_tokens_owner (owner, last_block DESC) | 1.85 GB | 13 | 2026-09-20 21:02 | wallet NFTs |
| idx_nft_sales_token_ts | 2.75 GB | 103 | 2026-09-20 21:44 | NFT token page |
| idx_token_balances_rank (token, balance DESC) | 13.83 GB | 398 | 2026-09-30 20:15 | holders page |
| idx_blocks_ts | 623 MB | 100 | 2026-09-30 20:07 | explorer |
| idx_pair_hourly_hour (hour DESC) | 116 MB | 22,590 | live | prefix of idx_pair_hourly_hour_pair (395 MB, 6,270 scans); both used; consolidation would save only 116 MB — not recommended |

## 3. Recommended DROP list — exact statements (NOT executed)

Total on disk today: **17.84 GB (16.6 GiB)**; ~10.9 GB of it is bloat in the
two native_transfers indexes that a reindex would also reclaim, but the
feature has no caller so dropping is strictly better (removes two btree
inserts per native transfer on the hottest explorer insert path: 55M inserts
in the window). `idx_swap_archive_pair_ts` (15.76 GB) was on this list until
2026-10-02 and must NOT be dropped (live consumer, see the revision note at
the top).

```sql
-- one statement per psql invocation; CONCURRENTLY cannot run inside a transaction block
SET lock_timeout = '30s';
DROP INDEX CONCURRENTLY IF EXISTS public.idx_nt_from_block;          --  5,912,231,936 B  native_transfers(from_addr, block_number DESC)
DROP INDEX CONCURRENTLY IF EXISTS public.idx_nt_to_block;            --  5,034,467,328 B  native_transfers(to_addr, block_number DESC)
DROP INDEX CONCURRENTLY IF EXISTS public.idx_nft_tr_token;           --  3,943,432,192 B  nft_transfers(contract, token_id)
DROP INDEX CONCURRENTLY IF EXISTS public.idx_nft_sales_buyer_ts;     --  1,133,461,504 B  nft_sales(buyer, ts DESC)
DROP INDEX CONCURRENTLY IF EXISTS public.idx_nft_sales_seller_ts;    --    739,598,336 B  nft_sales(seller, ts DESC)
DROP INDEX CONCURRENTLY IF EXISTS public.idx_nft_tr_to;              --    568,565,760 B  nft_transfers(to_addr)
DROP INDEX CONCURRENTLY IF EXISTS public.idx_nft_tr_from;            --    467,247,104 B  nft_transfers(from_addr)
DROP INDEX CONCURRENTLY IF EXISTS public.idx_nft1155_tr_token;       --     27,721,728 B  nft_1155_transfers(contract, token_id)
DROP INDEX CONCURRENTLY IF EXISTS public.idx_cc_creator;             --     10,739,712 B  contract_creations(creator)
DROP INDEX CONCURRENTLY IF EXISTS public.idx_labels_address;         --         16,384 B  entity_labels(address)
```

As a one-liner per statement from a workstation (the `SET` must ride in the
same session, so it is prefixed each time):

```bash
ssh box 'docker exec nest-pg psql -U nest -d nest -c "SET lock_timeout = '"'"'30s'"'"'" -c "DROP INDEX CONCURRENTLY IF EXISTS public.idx_nt_from_block"'
```

### Procedure (order is load-bearing)

1. **Code first — because of how boot DDL is gated.** Since 2026-08-25
   (commit 890f482, HANDOFF-2026-08-25 §1) `PgDatabase.init()`
   (`backend/src/database/PgDatabase.ts`, the FINGERPRINT GATE block) does
   not simply re-apply the schema files on every start. Each migrating store
   hashes its files — sha256 over file name + contents, in order; the DEX
   store is `schema-dex.sql` and **every role** migrates it
   (Application.ts:216-223), the explorer store is
   `schema-explorer.sql` + `schema-alerts.sql` and only the explorer role
   migrates it (:246-251; for that store the api role is DDL-free) — and
   compares the digest
   with `schema_state.fingerprint` for that store key under an advisory
   lock. Equal → `Postgres schema current — DDL skipped`: not one statement
   runs. Different → every file of the store is executed in full (idempotent
   DDL under `lock_timeout` 4 s, up to 8 attempts per file), then the new
   digest is stored. `DELETE FROM schema_state` forces the same full pass.

   Consequence for the drops: an ordinary `pm2 restart` after
   `DROP INDEX` rebuilds **nothing** — the files are unchanged, the gate
   skips. The rebuild arrives with the **first deploy that changes any
   schema file of the same store for an unrelated reason** (a new column,
   the `idx_nft_tr_block` addition in §7.1, even a comment edit): the
   mismatch runs the whole file, the ten `CREATE INDEX IF NOT EXISTS`
   lines find nothing and build every dropped index again with a plain
   `CREATE INDEX` — SHARE lock, inserts on that table stall for the whole
   build (HANDOFF-2026-08-23 §2 measured 1m44s for a 1.4 GB archive index,
   so a multi-GB index on a large heap is many minutes of frozen inserts) —
   weeks later, inside a deploy nobody associates with indexes. Removing the
   definitions BEFORE dropping closes that path. The removal itself changes
   the explorer store's fingerprint (since the 2026-10-02 revision it no
   longer edits `schema-dex.sql`), so its deploy is one full DDL pass of that
   store: harmless (deleting lines creates nothing, every remaining statement
   no-ops) but it does take the no-op ALTERs' ACCESS EXCLUSIVE requests, so
   ship it outside the dump window (scripts/ops/README.md, "The dump and
   deploys").

   Remove the ten definitions — verified line numbers on `staging` at
   ce3fd19:
   - `backend/db/postgres/schema-explorer.sql` :182-184 (idx_nft_tr_token,
     idx_nft_tr_to, idx_nft_tr_from), :221 (idx_nft1155_tr_token),
     :262-263 (idx_nt_from_block, idx_nt_to_block), :277 (idx_cc_creator),
     :323 (idx_labels_address), :392-393 (idx_nft_sales_buyer_ts,
     idx_nft_sales_seller_ts)
   - `backend/db/postgres/schema.sql` :313-314, :328, :374 (the combined
     legacy file; same four explorer indexes; no role applies it — only the
     local docker-compose initdb does — so it is consistency, not safety)
   - SQLite mirror `backend/src/database/Database.ts` :500-502, :540,
     :581-582, :595, :643, :702-703 (not fingerprint-gated, but SQLite is
     the rollback path only; same reason: consistency)

   Do **not** touch `schema-dex.sql` :368 / :377 or the SQLite mirror's
   swap_archive lines (:308-309 at ce3fd19). Those are
   idx_swap_archive_pair_ts and idx_swap_archive_block_logi, which have a
   live consumer, and CI fails if either definition is removed.

   Delete the dead methods with a note in the style of
   IExplorerRepositories.ts:140-145:
   - `INativeTransferRepository.byAddress` (IExplorerRepositories.ts:549,
     PgExplorerRepositories.ts:1473, NativeTransferRepository.ts:82,
     SqliteExplorerAdapter.ts:238)
   - `IContractCreationRepository.byCreator` (IExplorerRepositories.ts:575,
     PgExplorerRepositories.ts:1573, ContractCreationRepository.ts:109,
     SqliteExplorerAdapter.ts:255)
   - Optional, and no longer tied to any drop: `ISwapArchiveRepository.byPair`
     (PgDexRepositories.ts:2223, SwapArchiveRepository.ts:61-64,
     SqliteDexAdapter.ts:153) is still dead code. Its index stays (§2 #1).

   Deploy the explorer role (box) and confirm the gate actually ran the new
   files: its boot log shows `Postgres schema applied` (not `DDL skipped`)
   for the explorer store, and
   `SELECT store, applied_at FROM schema_state` carries a fresh stamp for
   `schema-explorer.sql+schema-alerts.sql`. The `schema-dex.sql` stamp stays
   as it was, because that file is unchanged.
   Only then drop. **With the definitions still in the files, the drops
   would hold until the next unrelated schema change and then be undone by
   a plain `CREATE INDEX` under the SHARE lock** (HANDOFF-2026-08-23 §2
   documents the same trap for the archive).

   **The two native_transfers indexes ride on Explorer Plan A.** Its PR-1
   deleted `INativeTransferRepository.byAddress`, their only reader, and its
   PR-3 (branch `feat/explorer-partition-manager`) removes idx_nt_from_block
   and idx_nt_to_block from `schema-explorer.sql`, where native_transfers
   becomes a range-partitioned parent. Once PR-3 is deployed and its
   fingerprint has been applied, those two may be dropped ahead of the other
   eight. From then on **a revert of PR-3 is a rollback of this runbook for
   them** (§5): the file it restores declares both again, and the first
   explorer boot after it would build them with a plain `CREATE INDEX` inside
   the boot transaction. That transaction holds SHARE on blocks,
   transactions, logs, token_transfers, native_transfers, token_balances and
   the nft tables until the build commits, and the explorer's boot, with its
   live tail, waits behind it (PGlite 16.4 rehearsal, review finding dorm-2).
   Revert PR-3 only after rebuilding both CONCURRENTLY (§5), or with those
   two lines left out of the restored `schema-explorer.sql`.
2. **Timing.** Never during the dump (pg_dump holds ACCESS SHARE on every
   table for its whole run; `DROP INDEX CONCURRENTLY` waits for every
   transaction that has the table open) and never 07:00-10:00Z (host
   snapshot). Run **12:00-20:00Z**, one statement at a time, largest first.
   If a statement times out on `lock_timeout` (autovacuum holds SHARE UPDATE
   EXCLUSIVE), just re-run it; a half-dropped index shows
   `indisvalid = false` and the same DROP finishes it.
3. **Verify.**
   `SELECT pg_size_pretty(sum(pg_relation_size(indexrelid))) FROM pg_stat_user_indexes`
   should fall from 490 GB by ~18 GB; watch nest-explorer `persistMs` for the
   win on native_transfers/nft_transfers inserts.

## 4. Owner-decision bucket (evidence says drop, but each needs a product/code call)

| Index | Size | Why not in §3 | Statement if approved |
|---|---|---|---|
| idx_swaps_recipient_ts + idx_swaps_sender_ts | 8.57 + 7.37 GB (partly bloated; swaps churns 118M ins / 84M del) | Serve only the cold-start fallback AnalyticsService.ts:1486-1488; the archive is seeded (233.7M rows, floor block 45,408,032) and every hot swap is archived at ingest, so the fallback cannot return rows a wallet lacks in the archive. Dropping without removing the fallback turns any unknown-wallet lookup into a 53 GB seq scan. Do: delete the fallback (+ `recentByWallet` :649, IRepositories.ts:164, SqliteDexAdapter.ts:72, SwapRepository.ts:336), deploy, then drop. | `DROP INDEX CONCURRENTLY IF EXISTS public.idx_swaps_recipient_ts;` `DROP INDEX CONCURRENTLY IF EXISTS public.idx_swaps_sender_ts;` |
| idx_pair_trader_vol | 3.08 GB (51.4M updates/27 d of write amplification) | Pair-page top-traders sort. Without it the planner uses pair_trader_stats_pkey (pair, trader) range + in-memory sort (hundreds-thousands of rows per pair). Keep if the pair page must stay O(limit) for whale pairs; drop if write cost matters more. | `DROP INDEX CONCURRENTLY IF EXISTS public.idx_pair_trader_vol;` |

Withdrawn 2026-10-02: `idx_swap_archive_block_logi` (7.82 GB) was offered here
as "droppable between attended reseeds". Since then the V4SwapReconciler reads
it on every unfiltered sweep chunk, all the time (see the revision note at the
top), so it is no longer droppable at all.

## 5. Rollback — rebuild statements, one paste away

Fetched read-only from `pg_indexes` on the box on 2026-09-30 (sizes are
`pg_size_pretty(pg_relation_size)` at that moment). Every definition is
exactly what the server reports, with `CONCURRENTLY` added so a rebuild never
takes the SHARE lock that stalls inserts. Rebuild time scales with the heap
size: the swap_archive one is 237M rows (~10-20 min plus I/O, as the reseed
script's own rebuild of its sibling shows); native_transfers rebuilds are
small because the heap is only 2.1M live rows — the old 5-6 GB was bloat.

The recommended ten (§3):

```sql
-- one statement per psql invocation; CONCURRENTLY cannot run inside a transaction block
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nt_from_block ON public.native_transfers USING btree (from_addr, block_number DESC); -- was 5638 MB (≈95% bloat)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nt_to_block ON public.native_transfers USING btree (to_addr, block_number DESC);     -- was 4801 MB (≈95% bloat)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nft_tr_token ON public.nft_transfers USING btree (contract, token_id);              -- was 3761 MB
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nft_sales_buyer_ts ON public.nft_sales USING btree (buyer, ts DESC);                -- was 1081 MB
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nft_sales_seller_ts ON public.nft_sales USING btree (seller, ts DESC);              -- was 705 MB
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nft_tr_to ON public.nft_transfers USING btree (to_addr);                            -- was 542 MB
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nft_tr_from ON public.nft_transfers USING btree (from_addr);                        -- was 446 MB
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nft1155_tr_token ON public.nft_1155_transfers USING btree (contract, token_id);     -- was 26 MB
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cc_creator ON public.contract_creations USING btree (creator);                      -- was 10 MB
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_labels_address ON public.entity_labels USING btree (address);                       -- was 16 kB
```

The owner-decision indexes (§4), should they be dropped and then wanted back:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_swaps_recipient_ts ON public.swaps USING btree (recipient, ts);                                          -- was 8171 MB
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_swaps_sender_ts ON public.swaps USING btree (sender, ts);                                                -- was 7025 MB
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pair_trader_vol ON public.pair_trader_stats USING btree (pair, ((buy_volume_usd + sell_volume_usd)) DESC); -- was 2938 MB
```

The two swap_archive indexes with a live consumer (§2 #1 and #3). Neither
should ever be dropped. If one is dropped by mistake, rebuild it at once: until
it is back, every reconciler chunk scans heap it cannot skip.

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_swap_archive_pair_ts ON public.swap_archive USING btree (pair, ts DESC);       -- was 15 GB
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_swap_archive_block_logi ON public.swap_archive USING btree (block, log_index); -- was 7461 MB (seed-trader-pnl.mjs:105-115 also rebuilds this one by itself)
```

Rollback also means restoring the schema-file lines and the repository
methods removed in §3 step 1 — `git revert` of that commit — and the order is
the mirror image of §3: **build first, revert second.** The revert changes
the fingerprint, so its first boot runs the full DDL pass (§3 step 1); if the
index is already back (built CONCURRENTLY above) the
`CREATE INDEX IF NOT EXISTS` line no-ops, if it is not, the line builds it
with a plain `CREATE INDEX` under exactly the SHARE lock the statements above
exist to avoid. Two things a rollback must therefore never rely on: a plain
restart (unchanged files → the gate skips, nothing is built) and the revert
alone (it builds, but blocking). A failed `CREATE INDEX CONCURRENTLY` leaves
an invalid index (`indisvalid = false` in `pg_index`) that `IF NOT EXISTS`
counts as existing; drop it with the §3 statement and re-run.

The same order binds a revert of Explorer Plan A PR-3 once idx_nt_from_block
and idx_nt_to_block are dropped (§3 step 1), whatever the revert is for: the
`schema-explorer.sql` it restores declares both. Either build the two with
the statements above before the revert deploys, without a `lock_timeout` and
outside the dump (00:30-05:45Z) and the 06:00-10:00Z heal and snapshot band,
or keep those two lines out of the reverted file.

## 6. Keep list (reasons)

- **Never droppable:** every `*_pkey` (incl. the four zero-scan PKs on
  tiny/empty tables), `idx_blocks_hash` (unique + `blocks WHERE hash=$1`
  :403), `idx_nft_listings_pk` (unique upsert key), `alert_rules_pkey`
  (referenced by three FKs).
- **Live consumer added after the evidence window (zero scans because it
  did not exist yet):** `idx_swap_archive_pair_ts` and
  `idx_swap_archive_block_logi` — V4SwapReconciler's per-chunk
  `keysInBlockRange` dedupe read (pool-filtered and unfiltered); block_logi
  is also the reseed keyset. Pinned in CI by PgDexRepositories.test.ts.
- **Dormant-job consumers (zero scans because the job is off):**
  `idx_tx_unenriched` (receipt backfill, 411 MB partial).
- **Feature-backing, never requested pre-launch, planner confirmed:**
  `idx_pair_trader_vol`, `idx_token_listings_liquidity` (ranking path — a
  drop would not change results, only plans, but keep and REINDEX),
  `idx_trader_leaderboard_pnl` (board), `idx_swaps_pair_ts`,
  `idx_swap_archive_trader_ts`, `idx_token_balances_wallet`,
  `idx_rel_src/dst`, `idx_nft_tokens_owner`, `idx_nft_sales_token_ts`,
  `idx_token_balances_rank`, `idx_blocks_ts`.
- **Correctness/scale, tiny:** `idx_alert_rules_owner_created`,
  `idx_alert_notifications_owner_unread`, `idx_alert_notifications_rule_id`
  (FK cascade), `idx_nft_tba_token`.
- **Bloat, not deadness (REINDEX CONCURRENTLY, owner-gated, separate
  task):** token_transfers_pkey 71.3 GB for 16.6M live rows, logs_pkey
  112.8 GB for 38.4M, transactions_pkey 34.5 GB + idx_tx_block 15.7 GB for
  72.7M, native_transfers_pkey 6.6 GB for 2.1M, idx_trader_leaderboard_pnl
  402 MB for 226k, idx_token_listings_liquidity/volume 317/471 MB for 126k.
  Root cause: the 7-day retention pruning (1.75B logs, 757M token_transfers,
  301M transactions deletes in 27 d; gap replay re-inserts old blocks that
  are pruned again). ~250 GB of index and ~150 GB of heap are reclaimable;
  it is also why pg_dump reads an 85 GB logs heap for ~12 GB of rows.

## 7. Two adjacent findings from the same evidence (not drops)

1. **Add** `CREATE INDEX CONCURRENTLY idx_nft_tr_block ON public.nft_transfers (block_number, log_index);`
   — `SELECT * FROM nft_transfers WHERE block_number BETWEEN $1 AND $2 ORDER BY block_number, log_index`
   (PgExplorerRepositories.ts:2038) = 178,075 calls × 2.27 s = **112 h** in
   27 d; idx_nft_tr_contract_block's scan count (178,076) equals the call
   count, i.e. the planner walks that 1.65 GB index end to end each call.
   Same shape on nft_1155_transfers (:2061). Build it CONCURRENTLY by hand
   first, then add the definition to `schema-explorer.sql` (and the SQLite
   mirror) in the same code change as the drops: that deploy's DDL pass
   (§3 step 1) then finds it present and no-ops instead of building a 48.6M-row
   index with a plain `CREATE INDEX` under the SHARE lock.
2. **listByToken storm:**
   `SELECT * FROM pairs WHERE token0=$1 OR token1=$1 ORDER BY last_ts DESC LIMIT $2`
   = **5.365 billion calls, 1,796 h** since 09-03; live rate **2,301 calls/s**
   (samples 20:48:54Z→20:51:21Z) from `nest-indexer` with the chain frozen.
   PgDexRepositories.ts:492 clears the whole 4,096-entry cache on overflow
   while the callers walk ~985k tokens. Separate task; biggest single lever
   on box CPU, dump time and explorer persist latency.
