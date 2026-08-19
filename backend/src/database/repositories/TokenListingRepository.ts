import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { TokenListingRow } from "../../interfaces";

type SortField = "volume" | "liquidity" | "recent";

/** Pre-aggregated screener rows — one row per listable base token. */
export class TokenListingRepository {
  private readonly replaceAllTx: (rows: TokenListingRow[]) => void;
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
        price_change_24h, liquidity_usd, pair_count, last_ts, updated_at
      ) VALUES (
        @address, @primaryPool, @volume24hUsd, @volume24hNative, @txns24h,
        @priceChange24h, @liquidityUsd, @pairCount, @lastTs, @updatedAt
      )
      ON CONFLICT(address) DO UPDATE SET
        primary_pool = excluded.primary_pool,
        volume_24h_usd = excluded.volume_24h_usd,
        volume_24h_native = excluded.volume_24h_native,
        txns_24h = excluded.txns_24h,
        price_change_24h = excluded.price_change_24h,
        liquidity_usd = excluded.liquidity_usd,
        pair_count = excluded.pair_count,
        last_ts = excluded.last_ts,
        updated_at = excluded.updated_at
    `);
    const selectAddresses = db.prepare(`SELECT address FROM token_listings`);
    const deleteByAddress = db.prepare(`DELETE FROM token_listings WHERE address = ?`);

    this.replaceAllTx = db.transaction((rows: TokenListingRow[]) => {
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
          pairCount: row.pairCount,
          lastTs: row.lastTs,
          updatedAt: row.updatedAt,
        });
      }
      // Key-set diff in JS (SQLite has no array parameter; a prepared
      // point-delete per stale key is already the batched form in-process).
      for (const r of selectAddresses.all() as Array<{ address: string }>) {
        if (!fresh.has(r.address)) deleteByAddress.run(r.address);
      }
    });

    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM token_listings`);

    const listCols = `
      SELECT
        address,
        primary_pool AS primaryPool,
        volume_24h_usd AS volume24hUsd,
        volume_24h_native AS volume24hNative,
        txns_24h AS txns24h,
        price_change_24h AS priceChange24h,
        liquidity_usd AS liquidityUsd,
        pair_count AS pairCount,
        last_ts AS lastTs,
        updated_at AS updatedAt
      FROM token_listings`;

    this.listByVolumeStmt = db.prepare(`${listCols} ORDER BY volume_24h_native DESC LIMIT @limit`);
    this.listByLiquidityStmt = db.prepare(`${listCols} ORDER BY liquidity_usd DESC LIMIT @limit`);
    this.listByRecentStmt = db.prepare(`${listCols} ORDER BY last_ts DESC LIMIT @limit`);
    this.getStmt = db.prepare(`${listCols} WHERE address = ?`);
  }

  public replaceAll(rows: TokenListingRow[]): void {
    this.replaceAllTx(rows);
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
