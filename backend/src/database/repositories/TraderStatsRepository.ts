import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { TraderStatsRow } from "../../interfaces";

interface TraderDelta {
  pair: string;
  trader: string;
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  buyCount: number;
  sellCount: number;
  netNative: number;
  ts: number;
}

interface StatRow {
  trader: string;
  buy_volume_usd: number;
  sell_volume_usd: number;
  buy_count: number;
  sell_count: number;
  net_native: number;
  first_ts: number;
  last_ts: number;
}

/**
 * SQLite-backed persistent per-pair / per-trader rollup. Powers top-trader
 * leaderboards; updated incrementally at ingest so it survives raw-swap pruning.
 */
export class TraderStatsRepository {
  private readonly upsertStmt: Statement;
  private readonly topVolStmt: Statement;
  private readonly topNetStmt: Statement;
  private readonly countStmt: Statement;
  private readonly applyManyTx: (deltas: TraderDelta[]) => void;

  constructor(db: SqliteDatabase) {
    this.upsertStmt = db.prepare(`
      INSERT INTO pair_trader_stats
        (pair, trader, buy_volume_usd, sell_volume_usd, buy_count, sell_count, net_native, first_ts, last_ts)
      VALUES
        (@pair, @trader, @buyVolumeUsd, @sellVolumeUsd, @buyCount, @sellCount, @netNative, @ts, @ts)
      ON CONFLICT(pair, trader) DO UPDATE SET
        buy_volume_usd = pair_trader_stats.buy_volume_usd + excluded.buy_volume_usd,
        sell_volume_usd = pair_trader_stats.sell_volume_usd + excluded.sell_volume_usd,
        buy_count = pair_trader_stats.buy_count + excluded.buy_count,
        sell_count = pair_trader_stats.sell_count + excluded.sell_count,
        net_native = pair_trader_stats.net_native + excluded.net_native,
        first_ts = MIN(pair_trader_stats.first_ts, excluded.first_ts),
        last_ts = MAX(pair_trader_stats.last_ts, excluded.last_ts)
    `);

    this.topVolStmt = db.prepare(`
      SELECT trader, buy_volume_usd, sell_volume_usd, buy_count, sell_count, net_native, first_ts, last_ts
      FROM pair_trader_stats
      WHERE pair = ?
      ORDER BY (buy_volume_usd + sell_volume_usd) DESC
      LIMIT ?
    `);
    this.topNetStmt = db.prepare(`
      SELECT trader, buy_volume_usd, sell_volume_usd, buy_count, sell_count, net_native, first_ts, last_ts
      FROM pair_trader_stats
      WHERE pair = ?
      ORDER BY net_native DESC
      LIMIT ?
    `);
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM pair_trader_stats`);

    this.applyManyTx = db.transaction((deltas: TraderDelta[]) => {
      for (const d of deltas) {
        this.upsertStmt.run({
          pair: d.pair.toLowerCase(),
          trader: d.trader.toLowerCase(),
          buyVolumeUsd: d.buyVolumeUsd,
          sellVolumeUsd: d.sellVolumeUsd,
          buyCount: d.buyCount,
          sellCount: d.sellCount,
          netNative: d.netNative,
          ts: d.ts,
        });
      }
    });
  }

  public applyMany(deltas: TraderDelta[]): void {
    if (deltas.length > 0) this.applyManyTx(deltas);
  }

  public topByPair(pair: string, limit: number, sort: "volume" | "net" = "volume"): TraderStatsRow[] {
    const lim = Math.max(1, Math.min(limit, 500));
    const stmt = sort === "net" ? this.topNetStmt : this.topVolStmt;
    const rows = stmt.all(pair.toLowerCase(), lim) as StatRow[];
    return rows.map((r) => ({
      trader: r.trader,
      buyVolumeUsd: r.buy_volume_usd,
      sellVolumeUsd: r.sell_volume_usd,
      buyCount: r.buy_count,
      sellCount: r.sell_count,
      netNative: r.net_native,
      firstTs: r.first_ts,
      lastTs: r.last_ts,
    }));
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }
}
