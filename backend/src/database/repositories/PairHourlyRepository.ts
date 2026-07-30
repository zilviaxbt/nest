import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { PairWindowStats } from "../../interfaces";

export interface HourlyBucket {
  pair: string;
  hour: number;
  volumeUsd: number;
  volumeNative: number;
  txCount: number;
  priceOpen: number | null;
  priceClose: number | null;
}

/** Hourly per-pair volume/price buckets — powers rolling 24h stats without scanning swaps. */
export class PairHourlyRepository {
  private readonly touchStmt: Statement;
  private readonly upsertStmt: Statement;
  private readonly rollingStmt: Statement;
  private readonly priceExtentsStmt: Statement;
  private readonly pruneStmt: Statement;
  private readonly countStmt: Statement;
  private readonly upsertManyTx: (rows: HourlyBucket[]) => void;
  private readonly replaceMaterializedTx: (stats: PairWindowStats[]) => void;
  private readonly listMaterializedStmt: Statement;

  constructor(db: SqliteDatabase) {
    this.touchStmt = db.prepare(`
      INSERT INTO pair_hourly (pair, hour, volume_usd, volume_native, tx_count, price_open, price_close)
      VALUES (@pair, @hour, @volumeUsd, @volumeNative, 1, @price, @price)
      ON CONFLICT(pair, hour) DO UPDATE SET
        volume_usd = pair_hourly.volume_usd + excluded.volume_usd,
        volume_native = pair_hourly.volume_native + excluded.volume_native,
        tx_count = MIN(pair_hourly.tx_count + 1, 1000000000),
        price_close = excluded.price_close
    `);

    this.upsertStmt = db.prepare(`
      INSERT INTO pair_hourly (pair, hour, volume_usd, volume_native, tx_count, price_open, price_close)
      VALUES (@pair, @hour, @volumeUsd, @volumeNative, @txCount, @priceOpen, @priceClose)
      ON CONFLICT(pair, hour) DO UPDATE SET
        volume_usd = excluded.volume_usd,
        volume_native = excluded.volume_native,
        tx_count = excluded.tx_count,
        price_open = excluded.price_open,
        price_close = excluded.price_close
    `);

    this.rollingStmt = db.prepare(`
      SELECT
        pair,
        SUM(volume_usd) AS volumeUsd,
        SUM(volume_native) AS volumeNative,
        SUM(tx_count) AS txCount
      FROM pair_hourly
      WHERE hour >= @since
      GROUP BY pair
    `);

    this.priceExtentsStmt = db.prepare(`
      SELECT pair, hour, price_open AS priceOpen, price_close AS priceClose
      FROM pair_hourly
      WHERE hour >= @since
      ORDER BY pair ASC, hour ASC
    `);

    this.pruneStmt = db.prepare(`DELETE FROM pair_hourly WHERE hour < @cutoff`);
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM pair_hourly`);

    this.upsertManyTx = db.transaction((rows: HourlyBucket[]) => {
      for (const row of rows) {
        this.upsertStmt.run({
          pair: row.pair.toLowerCase(),
          hour: row.hour,
          volumeUsd: row.volumeUsd,
          volumeNative: row.volumeNative,
          txCount: row.txCount,
          priceOpen: row.priceOpen,
          priceClose: row.priceClose,
        });
      }
    });

    const deleteMaterialized = db.prepare(`DELETE FROM pair_stats_24h`);
    const insertMaterialized = db.prepare(`
      INSERT INTO pair_stats_24h (
        pair, volume_usd, volume_native, tx_count, price_open, price_close, updated_at
      ) VALUES (
        @pair, @volumeUsd, @volumeNative, @txCount, @priceOpen, @priceClose, @updatedAt
      )
    `);
    this.replaceMaterializedTx = db.transaction((stats: PairWindowStats[]) => {
      deleteMaterialized.run();
      const now = Math.floor(Date.now() / 1000);
      for (const s of stats) {
        const tx = Number(s.txCount);
        insertMaterialized.run({
          pair: s.pair.toLowerCase(),
          volumeUsd: s.volumeUsd,
          volumeNative: s.volumeNative,
          txCount: Number.isFinite(tx) && tx >= 0 && tx < 1e9 ? Math.floor(tx) : 0,
          priceOpen: s.priceOpen,
          priceClose: s.priceClose,
          updatedAt: now,
        });
      }
    });
    this.listMaterializedStmt = db.prepare(`
      SELECT pair, volume_usd AS volumeUsd, volume_native AS volumeNative,
             tx_count AS txCount, price_open AS priceOpen, price_close AS priceClose
      FROM pair_stats_24h
    `);
  }

  public touch(
    pair: string,
    hour: number,
    volumeUsd: number,
    volumeNative: number,
    price: number | null,
  ): void {
    this.touchStmt.run({
      pair: pair.toLowerCase(),
      hour,
      volumeUsd,
      volumeNative,
      price: price ?? 0,
    });
  }

  public rolling24h(sinceTs: number): Map<string, PairWindowStats> {
    return this.rolling24hFiltered(sinceTs, null);
  }

  public rolling24hForPairs(sinceTs: number, pairs: readonly string[]): Map<string, PairWindowStats> {
    if (pairs.length === 0) return new Map();
    return this.rolling24hFiltered(
      sinceTs,
      new Set(pairs.map((p) => p.toLowerCase())),
    );
  }

  private rolling24hFiltered(
    sinceTs: number,
    onlyPairs: Set<string> | null,
  ): Map<string, PairWindowStats> {
    const sinceHour = sinceTs - (sinceTs % 3600);
    const rows = this.rollingStmt.all({ since: sinceHour }) as Array<{
      pair: string;
      volumeUsd: number;
      volumeNative: number;
      txCount: number;
    }>;

    const extents = this.priceExtentsStmt.all({ since: sinceHour }) as Array<{
      pair: string;
      hour: number;
      priceOpen: number | null;
      priceClose: number | null;
    }>;

    const openByPair = new Map<string, number | null>();
    const closeByPair = new Map<string, number | null>();
    for (const row of extents) {
      if (onlyPairs && !onlyPairs.has(row.pair)) continue;
      if (!openByPair.has(row.pair)) openByPair.set(row.pair, row.priceOpen);
      closeByPair.set(row.pair, row.priceClose);
    }

    const out = new Map<string, PairWindowStats>();
    for (const row of rows) {
      if (onlyPairs && !onlyPairs.has(row.pair)) continue;
      const tx = Number(row.txCount);
      out.set(row.pair, {
        pair: row.pair,
        volumeUsd: Number(row.volumeUsd) || 0,
        volumeNative: Number(row.volumeNative) || 0,
        txCount: Number.isFinite(tx) && tx >= 0 && tx < 1e9 ? Math.floor(tx) : 0,
        priceOpen: openByPair.get(row.pair) ?? null,
        priceClose: closeByPair.get(row.pair) ?? null,
      });
    }
    return out;
  }

  public upsertMany(rows: HourlyBucket[]): void {
    if (rows.length > 0) this.upsertManyTx(rows);
  }

  public replaceMaterialized24h(stats: Iterable<PairWindowStats>): void {
    this.replaceMaterializedTx([...stats]);
  }

  public materialized24h(): Map<string, PairWindowStats> {
    const rows = this.listMaterializedStmt.all() as Array<{
      pair: string;
      volumeUsd: number;
      volumeNative: number;
      txCount: number;
      priceOpen: number | null;
      priceClose: number | null;
    }>;
    const out = new Map<string, PairWindowStats>();
    for (const row of rows) {
      const tx = Number(row.txCount);
      out.set(row.pair, {
        pair: row.pair,
        volumeUsd: Number(row.volumeUsd) || 0,
        volumeNative: Number(row.volumeNative) || 0,
        txCount: Number.isFinite(tx) && tx >= 0 && tx < 1e9 ? Math.floor(tx) : 0,
        priceOpen: row.priceOpen,
        priceClose: row.priceClose,
      });
    }
    return out;
  }

  public pruneOlderThan(cutoffHour: number): number {
    return this.pruneStmt.run({ cutoff: cutoffHour }).changes;
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }
}
