import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { TraderLeaderboardRow, TraderPnlRow } from "../../types";
import { automatedReason } from "../../services/automatedTrader";

interface PnlDbRow {
  trader: string;
  token: string;
  bought_qty: number;
  bought_usd: number;
  sold_qty: number;
  sold_usd: number;
  position_qty: number;
  realized_pnl: number;
  trade_count: number;
  priced_trade_count: number;
  last_block: number;
  stale: number;
  first_ts: number;
  last_ts: number;
  retired_qty: number;
}

function toRow(r: PnlDbRow): TraderPnlRow {
  return {
    trader: r.trader,
    token: r.token,
    boughtQty: r.bought_qty,
    boughtUsd: r.bought_usd,
    soldQty: r.sold_qty,
    soldUsd: r.sold_usd,
    positionQty: r.position_qty,
    retiredQty: r.retired_qty ?? 0,
    realizedPnl: r.realized_pnl,
    tradeCount: r.trade_count,
    pricedTradeCount: r.priced_trade_count ?? 0,
    lastBlock: r.last_block ?? 0,
    // SQLite has no boolean; 0/1 round-trips through the same field.
    stale: Boolean(r.stale),
    firstTs: r.first_ts,
    lastTs: r.last_ts,
  };
}

/**
 * SQLite clamp-PnL accumulators — whole-row upserts only (order-sensitive
 * state; see ITraderPnlRepository). Mirrors PgTraderPnlRepository semantics.
 */
export class TraderPnlRepository {
  private readonly db: SqliteDatabase;
  private readonly getStmt: Statement;
  private readonly upsertStmt: Statement;
  private readonly byTraderStmt: Statement;
  private readonly boardStmt: Statement;
  private readonly boardTsStmt: Statement;
  private readonly countStmt: Statement;
  private readonly clearBoardStmt: Statement;
  private readonly totalsStmt: Statement;
  private readonly upsertManyTx: (rows: TraderPnlRow[]) => void;
  private readonly refreshTx: (opts: {
    minTrades: number;
    minVolumeUsd: number;
    computedTs: number;
  }) => number;

  constructor(db: SqliteDatabase) {
    // Kept for the rare query built at call time (openPositionsByTrader).
    this.db = db;
    this.getStmt = db.prepare(`SELECT * FROM trader_pnl WHERE trader = ? AND token = ?`);
    this.upsertStmt = db.prepare(`
      INSERT INTO trader_pnl
        (trader, token, bought_qty, bought_usd, sold_qty, sold_usd, position_qty, realized_pnl, trade_count, priced_trade_count, last_block, stale, first_ts, last_ts, retired_qty)
      VALUES
        (@trader, @token, @boughtQty, @boughtUsd, @soldQty, @soldUsd, @positionQty, @realizedPnl, @tradeCount, @pricedTradeCount, @lastBlock, @stale, @firstTs, @lastTs, @retiredQty)
      ON CONFLICT(trader, token) DO UPDATE SET
        bought_qty = excluded.bought_qty, bought_usd = excluded.bought_usd,
        sold_qty = excluded.sold_qty, sold_usd = excluded.sold_usd,
        position_qty = excluded.position_qty, realized_pnl = excluded.realized_pnl,
        trade_count = excluded.trade_count,
        priced_trade_count = excluded.priced_trade_count,
        last_block = excluded.last_block,
        stale = excluded.stale,
        first_ts = excluded.first_ts,
        last_ts = excluded.last_ts,
        retired_qty = excluded.retired_qty
    `);
    this.byTraderStmt = db.prepare(`
      SELECT * FROM trader_pnl WHERE trader = ?
      ORDER BY ABS(realized_pnl) DESC, (bought_usd + sold_usd) DESC
      LIMIT ?
    `);
    this.boardStmt = db.prepare(
      `SELECT * FROM trader_leaderboard ORDER BY realized_pnl DESC LIMIT ?`,
    );
    this.boardTsStmt = db.prepare(`SELECT MAX(computed_ts) AS c FROM trader_leaderboard`);
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM trader_pnl`);
    this.clearBoardStmt = db.prepare(`DELETE FROM trader_leaderboard`);
    this.totalsStmt = db.prepare(`
      SELECT COALESCE(SUM(realized_pnl),0) AS realized_pnl,
             COALESCE(SUM(bought_usd + sold_usd),0) AS volume_usd,
             COALESCE(SUM(trade_count),0) AS trade_count,
             COALESCE(SUM(priced_trade_count),0) AS priced_trade_count,
             COUNT(*) AS token_count,
             SUM(CASE WHEN realized_pnl > 0 THEN 1 ELSE 0 END) AS win_tokens,
             SUM(CASE WHEN realized_pnl < 0 THEN 1 ELSE 0 END) AS loss_tokens,
             COALESCE(MIN(first_ts),0) AS first_ts,
             COALESCE(MAX(last_ts),0) AS last_ts
        FROM trader_pnl WHERE trader = ?
    `);
    this.upsertManyTx = db.transaction((rows: TraderPnlRow[]) => {
      for (const r of rows) {
        this.upsertStmt.run({
          ...r,
          trader: r.trader.toLowerCase(),
          token: r.token.toLowerCase(),
          // better-sqlite3 refuses to bind a JS boolean.
          stale: r.stale ? 1 : 0,
        });
      }
    });
    this.refreshTx = db.transaction((opts) => {
      db.prepare(`DELETE FROM trader_leaderboard`).run();
      const info = db
        .prepare(
          `INSERT INTO trader_leaderboard
             (trader, realized_pnl, volume_usd, trade_count, priced_trade_count, token_count, win_tokens, loss_tokens, first_ts, last_ts, computed_ts)
           SELECT trader,
                  SUM(realized_pnl),
                  SUM(bought_usd + sold_usd),
                  SUM(trade_count),
                  SUM(priced_trade_count),
                  COUNT(*),
                  SUM(CASE WHEN realized_pnl > 0 THEN 1 ELSE 0 END),
                  SUM(CASE WHEN realized_pnl < 0 THEN 1 ELSE 0 END),
                  MIN(first_ts),
                  MAX(last_ts),
                  @computedTs
           FROM trader_pnl
           GROUP BY trader
           HAVING SUM(trade_count) >= @minTrades
              AND SUM(bought_usd + sold_usd) >= @minVolumeUsd`,
        )
        .run(opts);
      return info.changes;
    });
  }

  public getMany(keys: Array<{ trader: string; token: string }>): TraderPnlRow[] {
    const out: TraderPnlRow[] = [];
    for (const k of keys) {
      const row = this.getStmt.get(k.trader.toLowerCase(), k.token.toLowerCase()) as
        | PnlDbRow
        | undefined;
      if (row) out.push(toRow(row));
    }
    return out;
  }

  public upsertMany(rows: TraderPnlRow[]): void {
    if (rows.length === 0) return;
    this.upsertManyTx(rows);
  }

  public byTrader(trader: string, limit: number): TraderPnlRow[] {
    return (
      this.byTraderStmt.all(trader.toLowerCase(), Math.max(1, Math.min(500, limit))) as PnlDbRow[]
    ).map(toRow);
  }

  /** Sqlite mirror of the Pg open-positions read — rollback-path parity only. */
  public openPositionsByTrader(trader: string, limit: number): TraderPnlRow[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM trader_pnl WHERE trader = ? AND position_qty > 0
            ORDER BY bought_usd DESC LIMIT ?`,
        )
        .all(trader.toLowerCase(), Math.max(1, Math.min(500, limit))) as PnlDbRow[]
    ).map(toRow);
  }

  public totalsByTrader(trader: string): {
    realizedPnl: number;
    volumeUsd: number;
    tradeCount: number;
    pricedTradeCount: number;
    tokenCount: number;
    winTokens: number;
    lossTokens: number;
    firstTs: number;
    lastTs: number;
  } {
    const r = this.totalsStmt.get(trader.toLowerCase()) as {
      realized_pnl: number | null; volume_usd: number | null; trade_count: number | null;
      priced_trade_count: number | null; token_count: number | null;
      win_tokens: number | null; loss_tokens: number | null;
      first_ts: number | null; last_ts: number | null;
    };
    return {
      realizedPnl: r?.realized_pnl ?? 0,
      volumeUsd: r?.volume_usd ?? 0,
      tradeCount: r?.trade_count ?? 0,
      pricedTradeCount: r?.priced_trade_count ?? 0,
      tokenCount: r?.token_count ?? 0,
      winTokens: r?.win_tokens ?? 0,
      lossTokens: r?.loss_tokens ?? 0,
      firstTs: r?.first_ts ?? 0,
      lastTs: r?.last_ts ?? 0,
    };
  }

  public refreshLeaderboard(opts: {
    minTrades: number;
    minVolumeUsd: number;
    computedTs: number;
  }): number {
    return this.refreshTx(opts);
  }

  public leaderboard(limit: number, includeAutomated = false): TraderLeaderboardRow[] {
    // SQLite is the rollback path and carries far less data, so it filters in
    // JS against the same rule the Postgres SQL fragment encodes. Over-fetch
    // so hiding bots still fills the page.
    const fetch = includeAutomated ? limit : Math.min(200, limit * 4);
    const rows = this.boardStmt.all(Math.max(1, Math.min(200, fetch))) as Array<{
      trader: string; realized_pnl: number; volume_usd: number; trade_count: number;
      priced_trade_count: number; token_count: number; win_tokens: number;
      loss_tokens: number; first_ts: number; last_ts: number; computed_ts: number;
    }>;
    return rows
      .map((r) => ({
        trader: r.trader,
        realizedPnl: r.realized_pnl,
        volumeUsd: r.volume_usd,
        tradeCount: r.trade_count,
        pricedTradeCount: r.priced_trade_count ?? 0,
        tokenCount: r.token_count,
        winTokens: r.win_tokens,
        lossTokens: r.loss_tokens,
        lastTs: r.last_ts,
        computedTs: r.computed_ts,
        automatedReason: automatedReason({
          tradeCount: r.trade_count,
          tokenCount: r.token_count,
          firstTs: r.first_ts,
          lastTs: r.last_ts,
        }),
      }))
      .filter((r) => includeAutomated || r.automatedReason === null)
      .slice(0, Math.max(1, Math.min(200, limit)));
  }

  public countAutomated(): number {
    const rows = this.boardStmt.all(200) as Array<{
      trade_count: number;
      token_count: number;
      first_ts: number;
      last_ts: number;
    }>;
    return rows.filter(
      (r) =>
        automatedReason({
          tradeCount: r.trade_count,
          tokenCount: r.token_count,
          firstTs: r.first_ts,
          lastTs: r.last_ts,
        }) !== null,
    ).length;
  }

  public clearLeaderboard(): void {
    this.clearBoardStmt.run();
  }

  public leaderboardComputedTs(): number | null {
    const r = this.boardTsStmt.get() as { c: number | null };
    return r?.c ?? null;
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }
}
