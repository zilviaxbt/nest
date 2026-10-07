import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type {
  TokenListingRebuildParams,
  TokenListingRebuildResult,
  TokenListingRow,
} from "../../interfaces";
import { rawToNumber } from "../../utils";
import {
  bindSqliteListingRebuild,
  LISTING_LIQUIDITY_ORDER,
  LISTING_LIQUIDITY_USD_SQLITE,
  LISTING_REBUILD_SQLITE_SELECT,
  listingsStampOf,
  SQLITE_HAS_CANDIDATES,
  SQLITE_LISTINGS_RATE_UPSERT,
  usableListingsStamp,
} from "./listingRebuildSql";

type SortField = "volume" | "liquidity" | "recent";

/** Pre-aggregated screener rows — one row per listable base token. */
export class TokenListingRepository {
  /** Upsert + stale-key sweep; returns the number of departed keys deleted. */
  private readonly replaceAllTx: (rows: TokenListingRow[]) => number;
  /** replaceAllTx + the rate the rows were valued at (stamped `at`), in ONE transaction. */
  private readonly writeTx: (rows: TokenListingRow[], ethUsd: number | null, at: number | null) => number;
  private readonly rebuildTx: (p: TokenListingRebuildParams) => TokenListingRebuildResult;
  private readonly computeStmt: Statement;
  private readonly candidatesStmt: Statement;
  private readonly countStmt: Statement;
  private readonly listByVolumeStmt: Statement;
  private readonly listByLiquidityStmt: Statement;
  private readonly listByRecentStmt: Statement;
  private readonly getStmt: Statement;

  constructor(db: SqliteDatabase) {
    // In-place refresh (upsert + stale-key sweep), mirroring
    // PgTokenListingRepository.replaceAll: the old DELETE-all + reinsert
    // rewrote every row per refresh; the upsert touches survivors in place and
    // deletes only keys that left the fresh set. One db.transaction — readers
    // see the old snapshot or the new one, never a half-refreshed mix.
    const upsert = db.prepare(`
      INSERT INTO token_listings (
        address, primary_pool, volume_24h_usd, volume_24h_native, txns_24h,
        price_change_24h, liquidity_usd, liquidity_native, pair_count, last_ts, updated_at
      ) VALUES (
        @address, @primaryPool, @volume24hUsd, @volume24hNative, @txns24h,
        @priceChange24h, @liquidityUsd, @liquidityNative, @pairCount, @lastTs, @updatedAt
      )
      ON CONFLICT(address) DO UPDATE SET
        primary_pool = excluded.primary_pool,
        volume_24h_usd = excluded.volume_24h_usd,
        volume_24h_native = excluded.volume_24h_native,
        txns_24h = excluded.txns_24h,
        price_change_24h = excluded.price_change_24h,
        liquidity_usd = excluded.liquidity_usd,
        liquidity_native = excluded.liquidity_native,
        pair_count = excluded.pair_count,
        last_ts = excluded.last_ts,
        updated_at = excluded.updated_at
    `);
    const selectAddresses = db.prepare(`SELECT address FROM token_listings`);
    const deleteByAddress = db.prepare(`DELETE FROM token_listings WHERE address = ?`);

    this.replaceAllTx = db.transaction((rows: TokenListingRow[]): number => {
      const fresh = new Set<string>();
      for (const row of rows) {
        const address = row.address.toLowerCase();
        fresh.add(address);
        upsert.run({
          address,
          primaryPool: row.primaryPool.toLowerCase(),
          volume24hUsd: row.volume24hUsd,
          volume24hNative: row.volume24hNative,
          txns24h: row.txns24h,
          priceChange24h: row.priceChange24h,
          liquidityUsd: row.liquidityUsd,
          liquidityNative: row.liquidityNative,
          pairCount: row.pairCount,
          lastTs: row.lastTs,
          updatedAt: row.updatedAt,
        });
      }
      // Key-set diff in JS (SQLite has no array parameter; a prepared
      // point-delete per stale key is already the batched form in-process).
      let deleted = 0;
      for (const r of selectAddresses.all() as Array<{ address: string }>) {
        if (!fresh.has(r.address)) {
          deleteByAddress.run(r.address);
          deleted++;
        }
      }
      return deleted;
    });

    // The rate the rows were valued at commits with them (the Postgres
    // statement's `rate` CTE), stamped `at` — the now those rows carry — so a
    // reader converts liquidity_native at it for every row written here.
    const rateUpsert = db.prepare(SQLITE_LISTINGS_RATE_UPSERT);
    this.writeTx = db.transaction((rows: TokenListingRow[], ethUsd: number | null, at: number | null): number => {
      const deleted = this.replaceAllTx(rows);
      if (ethUsd !== null && at !== null) rateUpsert.run({ rate: String(ethUsd), at });
      return deleted;
    });

    // SQL-side rebuild twin (see listingRebuildSql.ts). Three UDFs make the
    // SQLite text BIT-identical to the reference JS fold, which is what lets
    // the parity suite assert whole rows with Object.is instead of tolerances:
    //  - nest_raw_to_number: the exact JS conversion, every throw→0 path included
    //    (SQLite has no arbitrary-precision decimal; CAST(… AS REAL) double-rounds);
    //  - nest_js_upper: SQLite's upper() is ASCII-only, JS/Postgres(en_US.utf8)
    //    both map e.g. 'daı' → 'DAI';
    //  - nest_seq_sum: SQLite 3.53's SUM is Kahan-Babuska (sum(1e16,1,1,-1e16)
    //    = 2 where JS sequential += gives 0); an ordered sequential += matches.
    // Two more serve the readers: nest_listings_rate / nest_listings_rate_at
    // are usableListingsStamp — the recorded `<rate>@<stamp>` parsed with
    // Number() (the exact inverse of the String() that wrote it), NULL unless
    // well-formed, within the arithmetic bounds and not absurdly in the future
    // of the clock SQL hands them.
    // Re-registration on the same handle replaces; each Database owns its
    // own repository instance anyway.
    db.function("nest_raw_to_number", { deterministic: true }, (raw, dec) =>
      rawToNumber(String(raw), Number(dec)),
    );
    db.function("nest_js_upper", { deterministic: true }, (s) =>
      s == null ? null : String(s).toUpperCase(),
    );
    db.aggregate("nest_seq_sum", {
      start: 0,
      step: (acc: number, v: number | null) => acc + (v ?? 0),
      deterministic: true,
    });
    db.function("nest_listings_rate", { deterministic: true }, (value, nowSec) =>
      usableListingsStamp(value, Number(nowSec))?.rate ?? null,
    );
    db.function("nest_listings_rate_at", { deterministic: true }, (value, nowSec) =>
      usableListingsStamp(value, Number(nowSec))?.at ?? null,
    );
    this.computeStmt = db.prepare(LISTING_REBUILD_SQLITE_SELECT);
    this.candidatesStmt = db.prepare(SQLITE_HAS_CANDIDATES);

    // The write reuses writeTx (nested db.transaction = SAVEPOINT), so wipe
    // semantics and reader atomicity are exactly today's. Guard #2 is
    // applied in JS here — the SQLite dialect has no data-modifying CTE to
    // carry it structurally the way the Postgres statement does. A refused
    // rebuild writes nothing, the rate included; a written one stamps p.now,
    // the updated_at its rows carry (the Postgres statement's $11).
    this.rebuildTx = db.transaction((p: TokenListingRebuildParams): TokenListingRebuildResult => {
      const rows = this.computeRows(p);
      const bound = bindSqliteListingRebuild(p);
      const hadCandidates = (this.candidatesStmt.get({ quotes: bound.quotes }) as { h: number }).h === 1;
      if (rows.length === 0 && hadCandidates) {
        return { rows: 0, hadCandidates: true, changed: 0, deleted: 0 };
      }
      const deleted = this.writeTx(rows, p.ethUsd, p.now);
      return { rows: rows.length, hadCandidates, changed: rows.length, deleted };
    });

    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM token_listings`);

    // liquidityUsd is computed at read time (LISTING_LIQUIDITY_USD_SQLITE):
    // liquidity_native × the recorded rate for rows no writer touched since
    // the stamp, the stored column otherwise.
    const listCols = `
      SELECT
        address,
        primary_pool AS primaryPool,
        volume_24h_usd AS volume24hUsd,
        volume_24h_native AS volume24hNative,
        txns_24h AS txns24h,
        price_change_24h AS priceChange24h,
        ${LISTING_LIQUIDITY_USD_SQLITE} AS liquidityUsd,
        liquidity_native AS liquidityNative,
        pair_count AS pairCount,
        last_ts AS lastTs,
        updated_at AS updatedAt
      FROM token_listings`;

    this.listByVolumeStmt = db.prepare(`${listCols} ORDER BY volume_24h_native DESC LIMIT @limit`);
    // LISTING_LIQUIDITY_ORDER, as on Postgres (NULLS LAST is SQLite's DESC
    // default anyway; spelled out so the two dialects read the same).
    this.listByLiquidityStmt = db.prepare(`${listCols} ORDER BY ${LISTING_LIQUIDITY_ORDER} LIMIT @limit`);
    this.listByRecentStmt = db.prepare(`${listCols} ORDER BY last_ts DESC LIMIT @limit`);
    this.getStmt = db.prepare(`${listCols} WHERE address = ?`);
  }

  /** In-place refresh; `ethUsd` (when given) is recorded in the same transaction, stamped with the now the rows carry. */
  public replaceAll(rows: TokenListingRow[], ethUsd: number | null = null): void {
    this.writeTx(rows, ethUsd, listingsStampOf(rows));
  }

  /** The rows {@link rebuild} would write, sorted by address (SELECT-only). */
  public computeRows(p: TokenListingRebuildParams): TokenListingRow[] {
    return this.computeStmt.all(bindSqliteListingRebuild(p)) as TokenListingRow[];
  }

  /** Server-side rebuild in one transaction; never wipes a nonempty market. */
  public rebuild(p: TokenListingRebuildParams): TokenListingRebuildResult {
    return this.rebuildTx(p);
  }

  public list(limit: number, sort: SortField = "volume"): TokenListingRow[] {
    const stmt =
      sort === "liquidity"
        ? this.listByLiquidityStmt
        : sort === "recent"
          ? this.listByRecentStmt
          : this.listByVolumeStmt;
    return stmt.all({ limit }) as TokenListingRow[];
  }

  /** Batch point-get keyed by (lowercased) address. In-process SQLite has no
   *  per-query round trip, so a prepared point-get per address is already the
   *  batched form here (the Postgres backend uses one `= ANY($1)` query). */
  public getMany(addresses: string[]): Map<string, TokenListingRow> {
    const out = new Map<string, TokenListingRow>();
    for (const addr of new Set(addresses.map((a) => a.toLowerCase()))) {
      const row = this.getStmt.get(addr) as TokenListingRow | undefined;
      if (row) out.set(row.address, row);
    }
    return out;
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }
}
