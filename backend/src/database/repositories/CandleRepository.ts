import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { CandleBucketDelta, CandleSeedPositions } from "../../interfaces";
import type { Candle } from "../../types";

/**
 * Intervals we persist at ingest time (matches frontend chart tabs). All six
 * advertised intervals are persisted so charts survive raw-swap pruning at every
 * zoom level (15m/4h previously fell back to raw swaps and died after the hot
 * window).
 */
export const PERSISTED_CANDLE_INTERVALS = [60, 300, 900, 3600, 14400, 86400] as const;

/**
 * "Fine" intervals subject to windowed retention. Coarse intervals (1h/4h/1d)
 * are kept forever so the full chart history is always available; only these
 * high-resolution tiers are pruned past `CANDLE_FINE_RETENTION_DAYS`.
 */
export const FINE_CANDLE_INTERVALS = [60, 300, 900] as const;

/** SQLite-backed OHLC store — survives raw swap pruning. */
export class CandleRepository {
  private readonly db: SqliteDatabase;
  private readonly touchStmt: Statement;
  private readonly upsertStmt: Statement;
  private readonly listStmt: Statement;
  private readonly listRecentStmt: Statement;
  private readonly pruneStmt: Statement;
  private readonly countStmt: Statement;
  private readonly insertManyTx: (
    rows: Array<Candle & { pair: string; intervalSec: number } & CandleSeedPositions>,
  ) => void;
  private readonly touchManyTx: (deltas: CandleBucketDelta[]) => void;

  constructor(db: SqliteDatabase) {
    // Distinct OHLC per column (a folded batch delta), unlike the old per-swap
    // touch that seeded all four from one price. open/close settle by CHAIN
    // POSITION, not write order: GapReplayer and the backward history backfill
    // legitimately deliver batches out of chain order, so `open` is taken only
    // when the delta's (open_block, open_log_index) is chain-EARLIER than the
    // row's recorded one, `close` only when chain-LATER. NULL recorded position
    // = unknown (pre-guard row or positionless rebuild); the first
    // position-carrying write claims it. Mirrors PgCandleRepository.touchMany.
    const openEarlier = `(candles.open_block IS NULL
        OR excluded.open_block < candles.open_block
        OR (excluded.open_block = candles.open_block
            AND excluded.open_log_index < candles.open_log_index))`;
    const closeLater = `(candles.close_block IS NULL
        OR excluded.close_block > candles.close_block
        OR (excluded.close_block = candles.close_block
            AND excluded.close_log_index > candles.close_log_index))`;
    this.touchStmt = db.prepare(`
      INSERT INTO candles (pair, interval_sec, time, open, high, low, close, volume,
                           open_block, open_log_index, close_block, close_log_index)
      VALUES (@pair, @intervalSec, @time, @open, @high, @low, @close, @volume,
              @openBlock, @openLogIndex, @closeBlock, @closeLogIndex)
      ON CONFLICT(pair, interval_sec, time) DO UPDATE SET
        open = CASE WHEN ${openEarlier} THEN excluded.open ELSE candles.open END,
        open_block = CASE WHEN ${openEarlier} THEN excluded.open_block ELSE candles.open_block END,
        open_log_index = CASE WHEN ${openEarlier} THEN excluded.open_log_index ELSE candles.open_log_index END,
        high = MAX(candles.high, excluded.high),
        low = MIN(candles.low, excluded.low),
        close = CASE WHEN ${closeLater} THEN excluded.close ELSE candles.close END,
        close_block = CASE WHEN ${closeLater} THEN excluded.close_block ELSE candles.close_block END,
        close_log_index = CASE WHEN ${closeLater} THEN excluded.close_log_index ELSE candles.close_log_index END,
        volume = candles.volume + excluded.volume
    `);

    // Authoritative full-row replace (backfill rebuild): guard columns are
    // REPLACED with the OHLC they describe; rows without positions reset the
    // guards to NULL = unknown. Mirrors PgCandleRepository.upsertMany.
    this.upsertStmt = db.prepare(`
      INSERT INTO candles (pair, interval_sec, time, open, high, low, close, volume,
                           open_block, open_log_index, close_block, close_log_index)
      VALUES (@pair, @intervalSec, @time, @open, @high, @low, @close, @volume,
              @openBlock, @openLogIndex, @closeBlock, @closeLogIndex)
      ON CONFLICT(pair, interval_sec, time) DO UPDATE SET
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        volume = excluded.volume,
        open_block = excluded.open_block,
        open_log_index = excluded.open_log_index,
        close_block = excluded.close_block,
        close_log_index = excluded.close_log_index
    `);

    this.listStmt = db.prepare(`
      SELECT time, open, high, low, close, volume
      FROM candles
      WHERE pair = @pair AND interval_sec = @intervalSec AND time BETWEEN @from AND @to
      ORDER BY time ASC
    `);

    // DESC + LIMIT walks the (pair, interval_sec, time DESC) index from the
    // newest bucket; reversed in JS so callers still get an ascending series.
    this.listRecentStmt = db.prepare(`
      SELECT time, open, high, low, close, volume
      FROM candles
      WHERE pair = @pair AND interval_sec = @intervalSec
      ORDER BY time DESC
      LIMIT @limit
    `);

    this.pruneStmt = db.prepare(`DELETE FROM candles WHERE time < @cutoff`);
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM candles`);
    this.db = db;

    this.insertManyTx = db.transaction(
      (rows: Array<Candle & { pair: string; intervalSec: number } & CandleSeedPositions>) => {
        for (const row of rows) {
          this.upsertStmt.run({
            pair: row.pair.toLowerCase(),
            intervalSec: row.intervalSec,
            time: row.time,
            open: row.open,
            high: row.high,
            low: row.low,
            close: row.close,
            volume: row.volume ?? 0,
            openBlock: row.openBlock ?? null,
            openLogIndex: row.openLogIndex ?? null,
            closeBlock: row.closeBlock ?? null,
            closeLogIndex: row.closeLogIndex ?? null,
          });
        }
      },
    );

    // In-process SQLite has no per-statement round trip, so a prepared-statement
    // loop inside one transaction is already the batched form here.
    this.touchManyTx = db.transaction((deltas: CandleBucketDelta[]) => {
      for (const d of deltas) {
        this.touchStmt.run({
          pair: d.pair.toLowerCase(),
          intervalSec: d.intervalSec,
          time: d.time,
          open: d.open,
          high: d.high,
          low: d.low,
          close: d.close,
          volume: d.volume,
          openBlock: d.openBlock,
          openLogIndex: d.openLogIndex,
          closeBlock: d.closeBlock,
          closeLogIndex: d.closeLogIndex,
        });
      }
    });
  }

  /** Apply one flush's folded bucket deltas (see {@link CandleBucketDelta}). */
  public touchMany(deltas: CandleBucketDelta[]): void {
    if (deltas.length > 0) this.touchManyTx(deltas);
  }

  public list(pair: string, intervalSec: number, from: number, to: number): Candle[] {
    return this.listStmt.all({
      pair: pair.toLowerCase(),
      intervalSec,
      from,
      to,
    }) as Candle[];
  }

  /** The newest `limit` buckets, in ascending time order (see ICandleRepository). */
  public listRecent(pair: string, intervalSec: number, limit: number): Candle[] {
    const rows = this.listRecentStmt.all({
      pair: pair.toLowerCase(),
      intervalSec,
      limit,
    }) as Candle[];
    return rows.reverse();
  }

  public upsertMany(
    rows: Array<Candle & { pair: string; intervalSec: number } & CandleSeedPositions>,
  ): void {
    if (rows.length > 0) this.insertManyTx(rows);
  }

  public pruneOlderThan(cutoffTs: number, intervals?: readonly number[]): number {
    if (intervals && intervals.length > 0) {
      const placeholders = intervals.map(() => "?").join(", ");
      const stmt = this.db.prepare(
        `DELETE FROM candles WHERE time < ? AND interval_sec IN (${placeholders})`,
      );
      return stmt.run(cutoffTs, ...intervals).changes;
    }
    return this.pruneStmt.run({ cutoff: cutoffTs }).changes;
  }

  /**
   * Bounded prune (mirrors swaps.pruneOlderThanChunk): the subquery seeks via
   * idx_candles_interval_time and the outer DELETE hits at most `limit` rowids,
   * so a large backlog drains across short transactions instead of one
   * unbounded full-scan DELETE blocking the writer.
   */
  public pruneOlderThanChunk(cutoffTs: number, limit: number, intervals?: readonly number[]): number {
    if (intervals && intervals.length > 0) {
      const placeholders = intervals.map(() => "?").join(", ");
      const stmt = this.db.prepare(
        `DELETE FROM candles WHERE rowid IN (
           SELECT rowid FROM candles WHERE time < ? AND interval_sec IN (${placeholders}) LIMIT ?
         )`,
      );
      return stmt.run(cutoffTs, ...intervals, limit).changes;
    }
    const stmt = this.db.prepare(
      `DELETE FROM candles WHERE rowid IN (SELECT rowid FROM candles WHERE time < ? LIMIT ?)`,
    );
    return stmt.run(cutoffTs, limit).changes;
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }
}
