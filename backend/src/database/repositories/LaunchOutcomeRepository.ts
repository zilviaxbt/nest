import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import { OUTCOME_MATURITY_SEC } from "../../services/deployerScore";
import type { Launch, LaunchOutcome } from "../../types";

/**
 * SQLite launch outcomes — rollback-path mirror of PgLaunchOutcomeRepository
 * (see that class and docs/proposals/deployer-safety-score.md for semantics).
 */

interface OutcomeRow {
  token: string;
  deployer: string;
  pool: string | null;
  launched_ts: number;
  peak_price: number | null;
  last_price: number | null;
  drawdown_pct: number | null;
  last_trade_ts: number | null;
  liquidity_usd: number | null;
  status: string;
  computed_ts: number;
}

function toOutcome(r: OutcomeRow): LaunchOutcome {
  return {
    token: r.token,
    deployer: r.deployer,
    pool: r.pool,
    launchedTs: r.launched_ts,
    peakPrice: r.peak_price,
    lastPrice: r.last_price,
    drawdownPct: r.drawdown_pct,
    lastTradeTs: r.last_trade_ts,
    liquidityUsd: r.liquidity_usd,
    status: r.status as LaunchOutcome["status"],
    computedTs: r.computed_ts,
  };
}

interface LaunchRowSql {
  token: string;
  deployer: string;
  pool: string;
  pair_token: string;
  factory: string;
  block: number;
  ts: number;
  tx_hash: string;
  initial_buy_amount: string;
}

export class LaunchOutcomeRepository {
  private readonly upsertStmt: Statement;
  private readonly missingStmt: Statement;
  private readonly dueStmt: Statement;
  private readonly countStmt: Statement;
  private readonly db: SqliteDatabase;
  private readonly upsertManyTx: (rows: LaunchOutcome[]) => void;

  constructor(db: SqliteDatabase) {
    this.db = db;
    this.upsertStmt = db.prepare(`
      INSERT INTO launch_outcomes
        (token, deployer, pool, launched_ts, peak_price, last_price, drawdown_pct, last_trade_ts, liquidity_usd, status, computed_ts)
      VALUES
        (@token, @deployer, @pool, @launchedTs, @peakPrice, @lastPrice, @drawdownPct, @lastTradeTs, @liquidityUsd, @status, @computedTs)
      ON CONFLICT(token) DO UPDATE SET
        deployer = excluded.deployer, pool = excluded.pool,
        launched_ts = excluded.launched_ts, peak_price = excluded.peak_price,
        last_price = excluded.last_price, drawdown_pct = excluded.drawdown_pct,
        last_trade_ts = excluded.last_trade_ts, liquidity_usd = excluded.liquidity_usd,
        status = excluded.status, computed_ts = excluded.computed_ts
    `);
    this.missingStmt = db.prepare(`
      SELECT l.* FROM launches l
      LEFT JOIN launch_outcomes o ON o.token = l.token
      WHERE o.token IS NULL AND l.deployer <> ''
      ORDER BY l.ts DESC LIMIT ?
    `);
    this.dueStmt = db.prepare(`
      SELECT * FROM launch_outcomes
      WHERE (status IN ('active','young') AND computed_ts < ?)
         OR (status NOT IN ('active','young') AND computed_ts < ?)
      ORDER BY computed_ts ASC LIMIT ?
    `);
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM launch_outcomes`);
    this.upsertManyTx = db.transaction((rows: LaunchOutcome[]) => {
      for (const r of rows) {
        this.upsertStmt.run({
          ...r,
          token: r.token.toLowerCase(),
          deployer: r.deployer.toLowerCase(),
          pool: r.pool?.toLowerCase() ?? null,
        });
      }
    });
  }

  public upsertMany(rows: LaunchOutcome[]): void {
    if (rows.length === 0) return;
    this.upsertManyTx(rows);
  }

  public getMany(tokens: string[]): Map<string, LaunchOutcome> {
    if (tokens.length === 0) return new Map();
    const placeholders = tokens.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM launch_outcomes WHERE token IN (${placeholders})`)
      .all(...tokens.map((t) => t.toLowerCase())) as OutcomeRow[];
    return new Map(rows.map((r) => [r.token, toOutcome(r)]));
  }

  public listMissing(limit: number): Launch[] {
    const rows = this.missingStmt.all(Math.max(1, Math.min(500, limit))) as LaunchRowSql[];
    return rows.map((r) => ({
      token: r.token,
      deployer: r.deployer,
      pool: r.pool,
      pairToken: r.pair_token,
      factory: r.factory,
      block: r.block,
      ts: r.ts,
      txHash: r.tx_hash,
      initialBuyAmount: r.initial_buy_amount,
    }));
  }

  public listRefreshDue(nowSec: number, limit: number): LaunchOutcome[] {
    const rows = this.dueStmt.all(
      nowSec - 3_600,
      nowSec - 7 * 86_400,
      Math.max(1, Math.min(500, limit)),
    ) as OutcomeRow[];
    return rows.map(toOutcome);
  }

  public summaryByDeployers(deployers: string[]): Array<{
    deployer: string;
    launches: number;
    active: number;
    inactive: number;
    collapsed: number;
  }> {
    if (deployers.length === 0) return [];
    // Judged history only — young rows count toward nothing (see the Pg twin).
    const placeholders = deployers.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT deployer,
                SUM(CASE WHEN status <> 'young' THEN 1 ELSE 0 END) AS launches,
                SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
                SUM(CASE WHEN status = 'inactive' THEN 1 ELSE 0 END) AS inactive,
                SUM(CASE WHEN status = 'collapsed' THEN 1 ELSE 0 END) AS collapsed
           FROM launch_outcomes
          WHERE deployer IN (${placeholders})
          GROUP BY deployer`,
      )
      .all(...deployers.map((d) => d.toLowerCase())) as Array<{
      deployer: string; launches: number; active: number; inactive: number;
      collapsed: number;
    }>;
    return rows.map((r) => ({
      deployer: r.deployer,
      launches: r.launches,
      active: r.active,
      inactive: r.inactive,
      collapsed: r.collapsed,
    }));
  }

  /** SQLite twin of PgLaunchOutcomeRepository.historyPopulationByDeployers. */
  public historyPopulationByDeployers(
    deployers: string[],
    nowSec: number,
  ): Map<string, { raw: number; judgeable: number }> {
    if (deployers.length === 0) return new Map();
    const placeholders = deployers.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT l.deployer,
                COUNT(*) AS raw,
                SUM(CASE WHEN l.ts <= ? OR EXISTS (
                      SELECT 1 FROM launch_outcomes o
                       WHERE o.token = l.token AND o.status = 'collapsed'
                    ) THEN 1 ELSE 0 END) AS judgeable
           FROM launches l
          WHERE l.deployer IN (${placeholders})
          GROUP BY l.deployer`,
      )
      .all(nowSec - OUTCOME_MATURITY_SEC, ...deployers.map((d) => d.toLowerCase())) as Array<{
      deployer: string; raw: number; judgeable: number;
    }>;
    return new Map(rows.map((r) => [r.deployer, { raw: r.raw, judgeable: r.judgeable }]));
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }
}
