import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { PairHourlyDelta, PairWindowStats } from "../../interfaces";

export interface HourlyBucket {
  pair: string;
  hour: number;
  volumeUsd: number;
  volumeNative: number;
  txCount: number;
  priceOpen: number | null;
  priceClose: number | null;
  /** Chain position of the priced swap behind priceOpen/priceClose (rebuild seeds). */
  openBlock?: number | null;
  openLogIndex?: number | null;
  closeBlock?: number | null;
  closeLogIndex?: number | null;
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
  private readonly touchManyTx: (deltas: PairHourlyDelta[]) => void;
  private readonly replaceMaterializedTx: (stats: PairWindowStats[]) => void;
  private readonly listMaterializedStmt: Statement;

  constructor(db: SqliteDatabase) {
    // Folded batch delta: tx_count advances by the delta's swap count, and
    // price_open/price_close settle by CHAIN POSITION via the same guard
    // columns as candles (earlier claims open, later claims close; NULL
    // recorded position = unknown/claimable). A delta with NULL positions (no
    // priced swap in its batch) can claim neither side. Mirrors
    // PgPairHourlyRepository.touchMany.
    const openEarlier = `(excluded.open_block IS NOT NULL
        AND (pair_hourly.open_block IS NULL
        OR excluded.open_block < pair_hourly.open_block
        OR (excluded.open_block = pair_hourly.open_block
            AND excluded.open_log_index < pair_hourly.open_log_index)))`;
    const closeLater = `(excluded.close_block IS NOT NULL
        AND (pair_hourly.close_block IS NULL
        OR excluded.close_block > pair_hourly.close_block
        OR (excluded.close_block = pair_hourly.close_block
            AND excluded.close_log_index > pair_hourly.close_log_index)))`;
    this.touchStmt = db.prepare(`
      INSERT INTO pair_hourly (pair, hour, volume_usd, volume_native, tx_count, price_open, price_close,
                               open_block, open_log_index, close_block, close_log_index)
      VALUES (@pair, @hour, @volumeUsd, @volumeNative, @txCount, @priceOpen, @priceClose,
              @openBlock, @openLogIndex, @closeBlock, @closeLogIndex)
      ON CONFLICT(pair, hour) DO UPDATE SET
        volume_usd = pair_hourly.volume_usd + excluded.volume_usd,
        volume_native = pair_hourly.volume_native + excluded.volume_native,
        tx_count = MIN(pair_hourly.tx_count + excluded.tx_count, 1000000000),
        price_open = CASE WHEN ${openEarlier} THEN excluded.price_open ELSE pair_hourly.price_open END,
        open_block = CASE WHEN ${openEarlier} THEN excluded.open_block ELSE pair_hourly.open_block END,
        open_log_index = CASE WHEN ${openEarlier} THEN excluded.open_log_index ELSE pair_hourly.open_log_index END,
        price_close = CASE WHEN ${closeLater} THEN excluded.price_close ELSE pair_hourly.price_close END,
        close_block = CASE WHEN ${closeLater} THEN excluded.close_block ELSE pair_hourly.close_block END,
        close_log_index = CASE WHEN ${closeLater} THEN excluded.close_log_index ELSE pair_hourly.close_log_index END
    `);

    // Authoritative full-row replace (backfill rebuild): guards move with the
    // values they describe; positionless rows reset them to NULL = unknown.
    this.upsertStmt = db.prepare(`
      INSERT INTO pair_hourly (pair, hour, volume_usd, volume_native, tx_count, price_open, price_close,
                               open_block, open_log_index, close_block, close_log_index)
      VALUES (@pair, @hour, @volumeUsd, @volumeNative, @txCount, @priceOpen, @priceClose,
              @openBlock, @openLogIndex, @closeBlock, @closeLogIndex)
      ON CONFLICT(pair, hour) DO UPDATE SET
        volume_usd = excluded.volume_usd,
        volume_native = excluded.volume_native,
        tx_count = excluded.tx_count,
        price_open = excluded.price_open,
        price_close = excluded.price_close,
        open_block = excluded.open_block,
        open_log_index = excluded.open_log_index,
        close_block = excluded.close_block,
        close_log_index = excluded.close_log_index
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
          openBlock: row.openBlock ?? null,
          openLogIndex: row.openLogIndex ?? null,
          closeBlock: row.closeBlock ?? null,
          closeLogIndex: row.closeLogIndex ?? null,
        });
      }
    });

    // In-process SQLite has no per-statement round trip, so a prepared-statement
    // loop inside one transaction is already the batched form here.
    this.touchManyTx = db.transaction((deltas: PairHourlyDelta[]) => {
      for (const d of deltas) {
        this.touchStmt.run({
          pair: d.pair.toLowerCase(),
          hour: d.hour,
          volumeUsd: d.volumeUsd,
          volumeNative: d.volumeNative,
          txCount: d.txCount,
          // Null prices persist as 0, matching the old per-row touch — but with
          // NULL guard positions, so any priced write later reclaims the side.
          priceOpen: d.priceOpen ?? 0,
          priceClose: d.priceClose ?? 0,
          openBlock: d.openBlock,
          openLogIndex: d.openLogIndex,
          closeBlock: d.closeBlock,
          closeLogIndex: d.closeLogIndex,
        });
      }
    });

    // In-place snapshot refresh (upsert + stale-key sweep), mirroring
    // PgPairHourlyRepository.replaceMaterialized24h: survivors update in
    // place, only pairs that left the fresh set are deleted — one
    // db.transaction, so readers never see a half-refreshed snapshot.
    const upsertMaterialized = db.prepare(`
      INSERT INTO pair_stats_24h (
        pair, volume_usd, volume_native, tx_count, price_open, price_close, updated_at
      ) VALUES (
        @pair, @volumeUsd, @volumeNative, @txCount, @priceOpen, @priceClose, @updatedAt
      )
      ON CONFLICT(pair) DO UPDATE SET
        volume_usd = excluded.volume_usd,
        volume_native = excluded.volume_native,
        tx_count = excluded.tx_count,
        price_open = excluded.price_open,
        price_close = excluded.price_close,
        updated_at = excluded.updated_at
    `);
    const selectMaterializedPairs = db.prepare(`SELECT pair FROM pair_stats_24h`);
    const deleteMaterializedByPair = db.prepare(`DELETE FROM pair_stats_24h WHERE pair = ?`);
    this.replaceMaterializedTx = db.transaction((stats: PairWindowStats[]) => {
      const now = Math.floor(Date.now() / 1000);
      const fresh = new Set<string>();
      for (const s of stats) {
        const pair = s.pair.toLowerCase();
        fresh.add(pair);
        const tx = Number(s.txCount);
        upsertMaterialized.run({
          pair,
          volumeUsd: s.volumeUsd,
          volumeNative: s.volumeNative,
          txCount: Number.isFinite(tx) && tx >= 0 && tx < 1e9 ? Math.floor(tx) : 0,
          priceOpen: s.priceOpen,
          priceClose: s.priceClose,
          updatedAt: now,
        });
      }
      for (const r of selectMaterializedPairs.all() as Array<{ pair: string }>) {
        if (!fresh.has(r.pair)) deleteMaterializedByPair.run(r.pair);
      }
    });
    this.listMaterializedStmt = db.prepare(`
      SELECT pair, volume_usd AS volumeUsd, volume_native AS volumeNative,
             tx_count AS txCount, price_open AS priceOpen, price_close AS priceClose
      FROM pair_stats_24h
    `);
  }

  /** Apply one flush's folded hourly deltas (see {@link PairHourlyDelta}). */
  public touchMany(deltas: PairHourlyDelta[]): void {
    if (deltas.length > 0) this.touchManyTx(deltas);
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
