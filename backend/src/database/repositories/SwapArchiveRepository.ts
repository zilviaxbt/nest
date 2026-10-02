import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { ArchivedSwap, ArchivedSwapKey } from "../../interfaces";

interface ArchiveRow {
  tx_hash: string;
  log_index: number;
  pair: string;
  trader: string;
  side: string;
  amount_usd: number | null;
  amount_native: number | null;
  price_usd: number | null;
  ts: number;
  block: number;
}

function toArchived(r: ArchiveRow): ArchivedSwap {
  return {
    txHash: r.tx_hash,
    logIndex: r.log_index,
    pair: r.pair,
    trader: r.trader,
    side: r.side,
    amountUsd: r.amount_usd,
    amountNative: r.amount_native,
    priceUsd: r.price_usd,
    ts: r.ts,
    block: r.block,
  };
}

/** SQLite-backed permanent compact swap archive (never pruned). */
export class SwapArchiveRepository {
  private readonly insertStmt: Statement;
  private readonly byTraderStmt: Statement;
  private readonly byTraderBeforeStmt: Statement;
  private readonly byPairStmt: Statement;
  private readonly byPairBeforeStmt: Statement;
  private readonly countStmt: Statement;
  private readonly minBlockStmt: Statement;
  private readonly keysByBlockRangeStmt: Statement;
  private readonly insertManyTx: (rows: ArchivedSwap[]) => ArchivedSwapKey[];
  /** Held for byTraderOnPairs, whose IN-list length varies per call. */
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
    this.insertStmt = db.prepare(`
      INSERT OR IGNORE INTO swap_archive
        (tx_hash, log_index, pair, trader, side, amount_usd, amount_native, price_usd, ts, block)
      VALUES
        (@txHash, @logIndex, @pair, @trader, @side, @amountUsd, @amountNative, @priceUsd, @ts, @block)
    `);
    this.byTraderStmt = db.prepare(
      `SELECT * FROM swap_archive WHERE trader = ? ORDER BY ts DESC, log_index DESC LIMIT ?`,
    );
    this.byTraderBeforeStmt = db.prepare(
      `SELECT * FROM swap_archive WHERE trader = ? AND ts < ? ORDER BY ts DESC, log_index DESC LIMIT ?`,
    );
    this.byPairStmt = db.prepare(
      `SELECT * FROM swap_archive WHERE pair = ? ORDER BY ts DESC, log_index DESC LIMIT ?`,
    );
    this.byPairBeforeStmt = db.prepare(
      `SELECT * FROM swap_archive WHERE pair = ? AND ts < ? ORDER BY ts DESC, log_index DESC LIMIT ?`,
    );
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM swap_archive`);
    this.minBlockStmt = db.prepare(`SELECT MIN(block) AS b FROM swap_archive`);
    this.keysByBlockRangeStmt = db.prepare(
      `SELECT block, log_index FROM swap_archive WHERE block >= ? AND block <= ?`,
    );

    // INSERT OR IGNORE reports changes=0 for a row the PK already holds, which
    // is how the genuinely-new keys the interface promises are collected (the
    // swaps insertMany idiom — SwapArchiveBackfiller's rollup-inflation guard).
    this.insertManyTx = db.transaction((rows: ArchivedSwap[]) => {
      const inserted: ArchivedSwapKey[] = [];
      for (const r of rows) {
        const res = this.insertStmt.run({
          txHash: r.txHash,
          logIndex: r.logIndex,
          pair: r.pair.toLowerCase(),
          trader: r.trader.toLowerCase(),
          side: r.side,
          amountUsd: r.amountUsd,
          amountNative: r.amountNative,
          priceUsd: r.priceUsd,
          ts: r.ts,
          block: r.block,
        });
        if (res.changes > 0) inserted.push({ txHash: r.txHash, logIndex: r.logIndex });
      }
      return inserted;
    });
  }

  public insertMany(rows: ArchivedSwap[]): ArchivedSwapKey[] {
    return rows.length > 0 ? this.insertManyTx(rows) : [];
  }

  public byTrader(trader: string, limit: number, beforeTs?: number): ArchivedSwap[] {
    const lim = Math.max(1, Math.min(limit, 1000));
    const t = trader.toLowerCase();
    const rows = (
      beforeTs != null
        ? this.byTraderBeforeStmt.all(t, beforeTs, lim)
        : this.byTraderStmt.all(t, lim)
    ) as ArchiveRow[];
    return rows.map(toArchived);
  }

  public byTraderOnPairs(trader: string, pairs: string[], limit: number): ArchivedSwap[] {
    if (pairs.length === 0) return [];
    // ASC chain order — a replay plays forward. Prepared per call: the IN
    // list length varies and this is an operator-scale read, not a hot path.
    const lim = Math.max(1, Math.min(limit, 1000));
    const placeholders = pairs.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM swap_archive WHERE trader = ? AND pair IN (${placeholders})
         ORDER BY block ASC, log_index ASC LIMIT ?`,
      )
      .all(trader.toLowerCase(), ...pairs.map((p) => p.toLowerCase()), lim) as ArchiveRow[];
    return rows.map(toArchived);
  }

  public byPair(pair: string, limit: number, beforeTs?: number): ArchivedSwap[] {
    const lim = Math.max(1, Math.min(limit, 1000));
    const p = pair.toLowerCase();
    const rows = (
      beforeTs != null ? this.byPairBeforeStmt.all(p, beforeTs, lim) : this.byPairStmt.all(p, lim)
    ) as ArchiveRow[];
    return rows.map(toArchived);
  }

  /** See ISwapArchiveRepository.keysInBlockRange (same SQL shape as the Postgres twin). */
  public keysInBlockRange(
    fromBlock: number,
    toBlock: number,
    filter?: { readonly pairs: readonly string[]; readonly fromTs: number; readonly toTs: number },
  ): string[] {
    let rows: Array<{ block: number; log_index: number }>;
    if (filter) {
      if (filter.pairs.length === 0) return [];
      const pairs = filter.pairs.map((p) => p.toLowerCase());
      rows = this.db
        .prepare(
          `SELECT block, log_index FROM swap_archive WHERE pair IN (${pairs.map(() => "?").join(",")})
           AND ts >= ? AND ts <= ? AND block >= ? AND block <= ?`,
        )
        .all(...pairs, filter.fromTs, filter.toTs, fromBlock, toBlock) as Array<{ block: number; log_index: number }>;
    } else {
      rows = this.keysByBlockRangeStmt.all(fromBlock, toBlock) as Array<{ block: number; log_index: number }>;
    }
    return rows.map((r) => `${r.block}-${r.log_index}`);
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }

  public minBlock(): number | null {
    const row = this.minBlockStmt.get() as { b: number | null };
    return row.b ?? null;
  }
}
