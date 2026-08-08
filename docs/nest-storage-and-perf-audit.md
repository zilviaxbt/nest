# Storage & performance audit — 2026-08-08

Findings from a six-track audit plus live measurement. Every claim below was
either read from code (file:line) or measured; where a number is derived,
that is stated. Items marked **DONE** are merged on `session/ui-pass-and-audit`.

---

## What was wrong, and what fixed it

### 1. Postgres was sized for a dataset 700x smaller than the real one — **DONE**

`shared_buffers` was **512 MB against a 374 GB database**. `random_page_cost`
was 4.0 and `effective_io_concurrency` 1 — values that describe a spinning
disk, not NVMe, so the planner avoided index scans that are far cheaper here.

Consequences measured before the change:

| | before | after |
|---|---|---|
| explorer core indexer | **0 blk/s**, frozen 40+ min | 13–18 blk/s |
| one explorer tick's `INSERT` | 347 s | ~1 s |
| `/screener` | 28.5 s | 0.9 s |
| `/api/explorer/overview` | 5.5 s | 0.17 s warm |
| RPC calls/min | 12 (starved) | ~990 |
| buffer hit ratio | — | 87 % |

Fixed in `docker-compose.yml`. `synchronous_commit=off` is unchanged and is
still flagged NOT production-ready by the existing note in that file.

### 2. `/api/pairs` cold rebuild took 49 seconds — **DONE**

Not SQL aggregation and not DTO building: ~88,000 sequential single-row
round trips. `listablePairs()` → `isListable()` → `price.isStablecoin()` →
`PriceService.tokenMeta()` → `SELECT * FROM tokens WHERE address=$1`, once per
pair. Now batch-loaded via `PriceService.primeTokens()`. **49 s → 1.0 s.**

`TokenListingService.refresh()` had the same defect with worse consequences —
it already batch-loaded the tokens and then threw the result away through
PriceService's separate memo. It runs **every 30 s on the indexer role**
against the same Postgres it writes to, at ~44 s per pass, so it never
finished before the next was due. Strong candidate contributor to the stalls.

`TOKEN_MEMO_MAX` was 50k against ~121k indexed tokens — the FIFO memo thrashed
by construction. Raised to 400k (entries are two scalars).

### 3. Three places stored a failed request as if it were data — **DONE**

- `lib/wallet/context.tsx` — `premium-check` had no `res.ok` check, so a 429
  parsed to `isPremium: false`. **A rate limit silently revoked a paying
  user's premium for the session.**
- `lib/swap/hooks/useWalletBalances.ts` — a non-ok response became an empty
  balance list, cached with a *fresh* timestamp: wallet showed 0, MAX computed
  0, and the age chrome said "just now" for a fetch that never happened.
- `components/defi/Sparkline.tsx` (earlier today) — cached a 429 for 60 s,
  which is why the DeFi chart column rendered blank.

### 4. Unbounded server-side caches — **DONE**

`swap/services/account-type.ts` (on the swap path, one entry per unique wallet,
forever) and the two bridge-adapter token caches. Both now bounded, with a
regression test that fails without the fix.

### 5. ~1 GiB index scan on every metrics poll — **DONE**

`countMissingReceipts()` ran `COUNT(*) FROM transactions WHERE gas_used IS
NULL` on the dashboard cadence. `idx_tx_unenriched` is partial on exactly those
rows, so its `reltuples` *is* the count — one catalog row instead of a gigabyte.

---

## Storage: the real numbers

**~62 KB of Postgres per indexed block.** At the chain's ~864k blocks/day that
is **~50 GiB/day saturated**. `logs` alone is half of it.

| table | size | rows/block | KB/block |
|---|---|---|---|
| `logs` | 186 GiB | 34.7 | **31.1** |
| `transactions` | 77 GiB | 12.6 | 18.3 |
| `token_transfers` | 68 GiB | 14.7 | 10.1 |
| `native_transfers` | 8.9 GiB | 2.9 | 1.7 |
| `blocks` | 2.8 GiB | 1.0 | 0.5 |

Free space is **569 GiB** (not 425 GB — that earlier figure was the Windows
volume, not the container's). At the saturated rate that is **~11 days**, but
the clock does not start until the archive node lands: today the indexer is
rate-limited and cannot reach that rate.

**Two rates were quoted during the audit and both are wrong as planning
numbers.** "54 GB/day" is the saturated projection; "9.3 GB/day" was measured
during an ingestion stall. Use ~50 GiB/day *post-node* for capacity planning.

### The explorer has holes

`explorerBackfillFloor` 16,030,499 → `explorerLastBlock` 31,276,125 is a
15.25 M-block window, but `blocks` holds only ~5.9 M rows. **~9.4 M blocks
(≈62 % of the window) were never indexed**, dropped by the fast-forward path
at `CoreIndexer.ts:275-286`, which advances the watermark with a warning and
**no gap record**. Re-indexing them post-node would cost **~583 GiB** — more
than the free disk.

---

## Owner decisions — needed before the archive node lands

1. **Retention window.** At ~50 GiB/day: 7 days ≈ 350 GiB (fits, tight);
   14 days ≈ 700 GiB (**does not fit**); 30 days ≈ 1.5 TiB (needs a bigger
   volume than the current 1007 GiB). Options: shorter window, more disk, or
   the cold Parquet tier sketched in `docs/nest-olap-seam.md`.
2. **Should `logs` get its own, much shorter window?** It is 50 % of growth,
   and after the NFT backfill completes its only user-visible consumer is the
   "Event logs" card on the tx page — a primary-key lookup. Half the savings
   for a fraction of the product cost. If chosen, `EventLogViewer.tsx:67` must
   stop saying "This transaction did not emit any logs" — that would be a lie.
3. **The 9.4 M skipped blocks.** Is the explorer a complete record or a rolling
   window? This is the same decision as #1 and cannot be deferred past the node.
4. **`EXPLORER_HISTORY_BACKFILL_BLOCKS`** is currently inert. Keep it on once
   retention exists? A pruner deleting from the bottom while a backfiller
   writes to the bottom is a treadmill.

---

## Remaining work, in order

**Before the node (all SAFE, reversible):**

- **Finish the NFT v2 backfill** — it gates all pruning, and it is scanning the
  186 GiB `logs` table the whole way. Skip the ERC-721 half when
  `explorer:nft_backfill_floor` (v1) already equals `blocks.minNumber()` (both
  verified 4,962,368); raise `chunkBlocks` from 2,000 (`Application.ts:763`) —
  9,825 chunks × 200 ms is ~33 min of pure sleep.
- **Drop `idx_logs_address_block` — 11 GiB, free.** `ILogRepository.byAddress`
  has **zero production callers**; the index also adds write amplification on
  the hottest insert path. Delete the method and both impls, then
  `DROP INDEX CONCURRENTLY`. Highest GiB per line of code on this list.
  *(Reversible — the index can be rebuilt — but it touches the DB, so held
  for owner sign-off.)*
- **Rate limits vs. real page demand.** Raise `token-detail` 60 → 240,
  `pair-activity`/`pair-stats` 60 → 240, `defi-pools` 30 → 120,
  `launchpad-status` 30 → 120. Give `useResolvedPool.ts` the shared-cache +
  in-flight-dedupe contract the codebase already implements three times
  (`token-image-cache`, `profile-cache`, `price-change-cache`) — up to 16
  multichart tiles currently fetch independently with a terminal error state.
- **`client-ip.ts` returns the literal `"unknown"`** when no proxy header
  arrives, which collapses every user into one rate-limit bucket. Set
  `TRUSTED_PROXY_HOPS` for the real topology and surface "unknown" on
  `/api/health` — otherwise every 30/min limit becomes a global cap in prod.
- **Disk-runway alarm in the War Room.** `logs` is not in `EXPLORER_TABLES`
  (`warroom.ts:378-385`), and nothing warns at N days remaining. Needed
  *before* pruning is enabled, not after.

**Then, gated on the owner decisions:**

- `backfillBalances()` guard — `token_balances` is rebuilt by summing
  `token_transfers`; once that is pruned the rebuild silently produces wrong
  balances. Must merge **before** any pruner is enabled.
- `ExplorerPruner` — delete via the `tx_hash` cascade (children before parent),
  **not** `DELETE FROM logs WHERE ts < x`: `logs` has no `ts` index, so that is
  a 186 GiB seq scan. Every child table has `tx_hash` as its leading PK column,
  so the cascade needs zero new indexes. Ship inert
  (`EXPLORER_RETENTION_DAYS=0`).
  **Gating correction:** do *not* use `min(timeCutoff, relBlock, nftFloor)`.
  The NFT floor is **descending** — everything *below* it is un-derived — so
  `min()` would authorise deleting exactly the rows the backfill still needs.
  Refuse to prune while `floor_v2 > blocks.minNumber()`.

---

## Claims that were investigated and REFUTED

Recorded so they are not re-derived later.

- **`EXPLORER_DECODER_VERSION` requires retaining logs.** No. Written once,
  never filtered on, no re-decode service exists; it surfaces only as a
  cosmetic label. The comment at `CoreIndexer.ts:44` should say so.
- **Serve `/api/pairs` from `token_listings`.** No — that table is
  token-grained; `PairDTO` is pool-grained and needs `feeTier`. Use
  `pair_stats_24h` if a structural fix is wanted.
- **Delete the 52 GB legacy `backend/data/nest.db`.** Not free: it still holds
  the DEX meta watermarks (`Application.ts:162`) and the alerts subsystem reads
  them. It is also on a different volume, so removing it would not help the
  Postgres runway.
- **`CANDLE_RETENTION_DAYS` is live.** It is parsed and set but no pruner uses
  it; coarse candles are kept forever. `docs/HANDOFF.md:193` is wrong and will
  mislead an operator during a disk emergency.
- **Add `idx_tx_missing_receipts`.** Already exists as `idx_tx_unenriched`.
- **`ReceiptEnricher` full-scans `transactions` every tick.** No — that query
  is a unique-over-index-only-scan that stops early.
