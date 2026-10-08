import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { PairWindowStats, PriceTrailRow } from "../../interfaces";
import type { Candle, Swap } from "../../types";

interface SwapRow {
  id: string;
  pair: string;
  block: number;
  ts: number;
  tx_hash: string;
  log_index: number;
  sender: string;
  recipient: string;
  amount0_in: string;
  amount1_in: string;
  amount0_out: string;
  amount1_out: string;
  price: number | null;
  price_usd: number | null;
  amount_native: number | null;
  amount_usd: number | null;
}

function toSwap(row: SwapRow): Swap {
  return {
    id: row.id,
    pair: row.pair,
    block: row.block,
    ts: row.ts,
    txHash: row.tx_hash,
    logIndex: row.log_index,
    sender: row.sender,
    recipient: row.recipient,
    amount0In: row.amount0_in,
    amount1In: row.amount1_in,
    amount0Out: row.amount0_out,
    amount1Out: row.amount1_out,
    price: row.price,
    priceUsd: row.price_usd,
    amountNative: row.amount_native,
    amountUsd: row.amount_usd,
  };
}

/** SQLite-backed swap store + derived analytics (candles, recent trades, stats). */
export class SwapRepository {
  private readonly insertStmt: Statement;
  private readonly recentByPairStmt: Statement;
  private readonly recentStmt: Statement;
  private readonly recentSinceStmt: Statement;
  private readonly recentByWalletStmt: Statement;
  private readonly byBlockRangeStmt: Statement;
  private readonly priceTrailBeforeStmt: Statement;
  private readonly priceTrailSpanStmt: Statement;
  private readonly candlesStmt: Statement;
  private readonly windowStmt: Statement;
  private readonly countStmt: Statement;
  private readonly pruneStmt: Statement;
  private readonly pruneChunkStmt: Statement;
  private readonly distinctPairsStmt: Statement;
  private readonly boundsStmt: Statement;
  private readonly activityRowsStmt: Statement;
  private readonly windowStatsBase0Stmt: Statement;
  private readonly windowStatsBase1Stmt: Statement;
  private readonly activityStatsBase0Stmt: Statement;
  private readonly activityStatsBase1Stmt: Statement;
  private readonly firstPriceStmt: Statement;
  private readonly lastPriceStmt: Statement;
  private readonly hourlyStmt: Statement;
  private readonly insertManyTx: (swaps: Swap[]) => string[];
  /** Kept for the rare query built at call time — see recent()'s minUsd path. */
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
    this.insertStmt = db.prepare(`
      INSERT OR IGNORE INTO swaps
        (id, pair, block, ts, tx_hash, log_index, sender, recipient,
         amount0_in, amount1_in, amount0_out, amount1_out, price, price_usd, amount_native, amount_usd)
      VALUES
        (@id, @pair, @block, @ts, @txHash, @logIndex, @sender, @recipient,
         @amount0In, @amount1In, @amount0Out, @amount1Out, @price, @priceUsd, @amountNative, @amountUsd)
    `);
    this.recentByPairStmt = db.prepare(
      `SELECT * FROM swaps WHERE pair = ? ORDER BY ts DESC, log_index DESC LIMIT ?`,
    );
    this.recentStmt = db.prepare(`SELECT * FROM swaps ORDER BY ts DESC, log_index DESC LIMIT ?`);
    this.recentSinceStmt = db.prepare(
      `SELECT * FROM swaps WHERE ts >= ? ORDER BY ts DESC, log_index DESC LIMIT ?`,
    );
    // UNION (not OR) so SQLite can use recipient/sender indexes on large tables.
    this.recentByWalletStmt = db.prepare(`
      SELECT * FROM (
        SELECT * FROM swaps WHERE recipient = ? ORDER BY ts DESC, log_index DESC LIMIT ?
      )
      UNION
      SELECT * FROM (
        SELECT * FROM swaps WHERE sender = ? ORDER BY ts DESC, log_index DESC LIMIT ?
      )
      ORDER BY ts DESC, log_index DESC
      LIMIT ?
    `);
    // The alerts evaluator's stream tail: one bounded window per tick, oldest
    // first so transition conditions see swaps in chain order (idx_swaps_block).
    this.byBlockRangeStmt = db.prepare(
      `SELECT * FROM swaps WHERE block BETWEEN ? AND ? ORDER BY block ASC, log_index ASC`,
    );
    // Same two legs as PgSwapRepository.priceTrail (idx_swaps_pair_ts).
    this.priceTrailBeforeStmt = db.prepare(
      `SELECT ts, price, block, log_index AS logIndex FROM swaps
       WHERE pair = ? AND ts >= ? AND ts < ? AND price > 0 AND amount_native >= ?
       ORDER BY ts DESC, block DESC, log_index DESC LIMIT ?`,
    );
    this.priceTrailSpanStmt = db.prepare(
      `SELECT ts, price, block, log_index AS logIndex FROM swaps
       WHERE pair = ? AND ts >= ? AND ts <= ? AND price > 0 AND amount_native >= ?
       ORDER BY ts ASC, block ASC, log_index ASC LIMIT ?`,
    );

    // Integer bucket: bound @interval is REAL in SQLite, so (ts/@interval)*@interval
    // does not floor — each swap gets its own bucket. Use modulo instead.
    // USD only — no COALESCE(price_usd, price) / amount_native fallback: the
    // candle series is single-unit, so a swap the pricer couldn't value in USD
    // is excluded (price AND volume) rather than folded in as a native-ratio
    // number; a pricing outage yields an honestly missing/lighter bucket, not a
    // permanently unit-mixed one. Windows order by (block, log_index) — true
    // chain order (ts ties across blocks in the same second) — and each bucket
    // carries its open/close positions to seed the candles table's out-of-order
    // guards on rebuild. Mirrors PgSwapRepository.candles.
    this.candlesStmt = db.prepare(`
      WITH pts AS (
        SELECT
          (ts - ts % @interval) AS bucket,
          price_usd AS p,
          COALESCE(amount_usd, 0) AS vol,
          block, log_index,
          ROW_NUMBER() OVER (PARTITION BY (ts - ts % @interval) ORDER BY block ASC, log_index ASC) AS rn_first,
          ROW_NUMBER() OVER (PARTITION BY (ts - ts % @interval) ORDER BY block DESC, log_index DESC) AS rn_last
        FROM swaps
        WHERE pair = @pair AND ts BETWEEN @from AND @to AND price_usd IS NOT NULL
      )
      SELECT
        bucket AS time,
        MAX(CASE WHEN rn_first = 1 THEN p END) AS open,
        MAX(p) AS high,
        MIN(p) AS low,
        MAX(CASE WHEN rn_last = 1 THEN p END) AS close,
        SUM(vol) AS volume,
        MAX(CASE WHEN rn_first = 1 THEN block END) AS openBlock,
        MAX(CASE WHEN rn_first = 1 THEN log_index END) AS openLogIndex,
        MAX(CASE WHEN rn_last = 1 THEN block END) AS closeBlock,
        MAX(CASE WHEN rn_last = 1 THEN log_index END) AS closeLogIndex
      FROM pts
      GROUP BY bucket
      ORDER BY bucket ASC
    `);

    this.windowStmt = db.prepare(`
      WITH pts AS (
        SELECT
          pair,
          COALESCE(amount_usd, 0) AS vusd,
          COALESCE(amount_native, 0) AS vnat,
          price,
          ROW_NUMBER() OVER (PARTITION BY pair ORDER BY ts ASC, log_index ASC) AS rn_first,
          ROW_NUMBER() OVER (PARTITION BY pair ORDER BY ts DESC, log_index DESC) AS rn_last
        FROM swaps
        WHERE ts >= @since
      )
      SELECT
        pair,
        SUM(vusd) AS volumeUsd,
        SUM(vnat) AS volumeNative,
        COUNT(*) AS txCount,
        MAX(CASE WHEN rn_first = 1 THEN price END) AS priceOpen,
        MAX(CASE WHEN rn_last = 1 THEN price END) AS priceClose
      FROM pts
      GROUP BY pair
    `);

    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM swaps`);
    this.pruneStmt = db.prepare(`DELETE FROM swaps WHERE ts < ?`);
    // Bounded prune: delete at most `limit` old rows per call so a huge backlog
    // (e.g. after a multi-day gap) doesn't block the thread in one transaction.
    // The subquery seeks via idx_swaps_ts; the delete hits the `id` primary key.
    this.pruneChunkStmt = db.prepare(
      `DELETE FROM swaps WHERE id IN (SELECT id FROM swaps WHERE ts < ? LIMIT ?)`,
    );
    this.distinctPairsStmt = db.prepare(`SELECT DISTINCT pair FROM swaps`);
    this.boundsStmt = db.prepare(`SELECT MIN(ts) AS minTs, MAX(ts) AS maxTs FROM swaps`);
    this.activityRowsStmt = db.prepare(`
      SELECT ts, amount0_in, amount1_in, amount0_out, amount1_out,
             amount_usd, amount_native, price, price_usd, sender, recipient
      FROM swaps
      WHERE pair = ? AND ts >= ?
    `);

    // Buy orientation: base leaving the pool (net < 0) ⇒ a trader bought. Sign is
    // exact under REAL because a V2 swap moves each token in XOR out (other side 0).
    const buyExpr = (baseCol: "0" | "1") =>
      `(CAST(amount${baseCol}_in AS REAL) - CAST(amount${baseCol}_out AS REAL)) < 0`;
    // Trader wallet; empty string collapses to NULL so COUNT(DISTINCT) ignores it.
    const walletExpr = `NULLIF(LOWER(COALESCE(NULLIF(recipient, ''), sender)), '')`;

    // Multi-window pair stats computed entirely in SQLite (no per-row JS
    // materialization). The four DexScreener windows nest and all end at "now", so
    // one indexed range scan over the pair's last 24h fills every window via
    // conditional aggregation.
    const windowStatsSql = (baseCol: "0" | "1"): string => {
      const buy = buyExpr(baseCol);
      const cols: string[] = ["MAX(ts) AS lastTs"];
      for (let i = 0; i < 4; i++) {
        const inWin = `ts >= @w${i}`;
        cols.push(
          `SUM(CASE WHEN ${inWin} THEN 1 ELSE 0 END) AS txns${i}`,
          `SUM(CASE WHEN ${inWin} THEN COALESCE(amount_usd, 0) ELSE 0 END) AS vusd${i}`,
          `SUM(CASE WHEN ${inWin} THEN COALESCE(amount_native, 0) ELSE 0 END) AS vnat${i}`,
          `SUM(CASE WHEN ${inWin} AND ${buy} THEN 1 ELSE 0 END) AS buys${i}`,
          `SUM(CASE WHEN ${inWin} AND NOT (${buy}) THEN 1 ELSE 0 END) AS sells${i}`,
          `SUM(CASE WHEN ${inWin} AND ${buy} THEN COALESCE(amount_usd, 0) ELSE 0 END) AS bvusd${i}`,
          `SUM(CASE WHEN ${inWin} AND NOT (${buy}) THEN COALESCE(amount_usd, 0) ELSE 0 END) AS svusd${i}`,
          `COUNT(DISTINCT CASE WHEN ${inWin} THEN ${walletExpr} END) AS makers${i}`,
        );
      }
      return `SELECT ${cols.join(", ")} FROM swaps WHERE pair = @pair AND ts >= @w3`;
    };
    this.windowStatsBase0Stmt = db.prepare(windowStatsSql("0"));
    this.windowStatsBase1Stmt = db.prepare(windowStatsSql("1"));

    // Single-window activity with buy/sell split + DISTINCT buyers/sellers, also
    // aggregated in SQLite. One indexed range scan over [since, now] for the pair.
    const activityStatsSql = (baseCol: "0" | "1"): string => {
      const buy = buyExpr(baseCol);
      return `SELECT
        SUM(CASE WHEN ${buy} THEN 1 ELSE 0 END) AS buys,
        SUM(CASE WHEN NOT (${buy}) THEN 1 ELSE 0 END) AS sells,
        SUM(CASE WHEN ${buy} THEN COALESCE(amount_usd, 0) ELSE 0 END) AS buyVolumeUsd,
        SUM(CASE WHEN NOT (${buy}) THEN COALESCE(amount_usd, 0) ELSE 0 END) AS sellVolumeUsd,
        COUNT(DISTINCT CASE WHEN ${buy} THEN ${walletExpr} END) AS buyers,
        COUNT(DISTINCT CASE WHEN NOT (${buy}) THEN ${walletExpr} END) AS sellers
      FROM swaps WHERE pair = @pair AND ts >= @since`;
    };
    this.activityStatsBase0Stmt = db.prepare(activityStatsSql("0"));
    this.activityStatsBase1Stmt = db.prepare(activityStatsSql("1"));

    // First/last positive NATIVE-ratio price (`price`) in a window (indexed
    // LIMIT-1 seeks) → the open/close behind pairWindowStats' priceChange.
    // `price` only, never COALESCE(price_usd, price): the two values are
    // divided into a ratio, so both ends must be the SAME unit — the old
    // COALESCE could return a USD open against a native-ratio close whenever
    // the USD pricer was warm for one end and cold for the other. `price`
    // matches every sibling open/close source (windowStats, hourlyBuckets,
    // pair_hourly), and price_usd is derived from it, so dropping the
    // fallback loses zero coverage; a window with no native-priced swap
    // reports an honest null. Mirrors PgSwapRepository.firstPrice/lastPrice.
    this.firstPriceStmt = db.prepare(
      `SELECT price AS px FROM swaps
       WHERE pair = ? AND ts >= ? AND price > 0
       ORDER BY ts ASC, log_index ASC LIMIT 1`,
    );
    this.lastPriceStmt = db.prepare(
      `SELECT price AS px FROM swaps
       WHERE pair = ? AND ts >= ? AND price > 0
       ORDER BY ts DESC, log_index DESC LIMIT 1`,
    );

    // Windows order by (block, log_index) — true chain order (ts ties across
    // blocks within a second). Positions emit only when the selected swap HAS a
    // price, so a null priceOpen/priceClose ships null positions and can never
    // claim a pair_hourly guard slot. Mirrors PgSwapRepository.hourlyBuckets.
    this.hourlyStmt = db.prepare(`
      WITH pts AS (
        SELECT
          pair,
          (ts - ts % 3600) AS hour,
          COALESCE(amount_usd, 0) AS vusd,
          COALESCE(amount_native, 0) AS vnat,
          price,
          block, log_index,
          ROW_NUMBER() OVER (PARTITION BY pair, (ts - ts % 3600) ORDER BY block ASC, log_index ASC) AS rn_first,
          ROW_NUMBER() OVER (PARTITION BY pair, (ts - ts % 3600) ORDER BY block DESC, log_index DESC) AS rn_last
        FROM swaps
        WHERE ts BETWEEN @from AND @to
      )
      SELECT
        pair,
        hour,
        SUM(vusd) AS volumeUsd,
        SUM(vnat) AS volumeNative,
        COUNT(*) AS txCount,
        MAX(CASE WHEN rn_first = 1 THEN price END) AS priceOpen,
        MAX(CASE WHEN rn_last = 1 THEN price END) AS priceClose,
        MAX(CASE WHEN rn_first = 1 AND price IS NOT NULL THEN block END) AS openBlock,
        MAX(CASE WHEN rn_first = 1 AND price IS NOT NULL THEN log_index END) AS openLogIndex,
        MAX(CASE WHEN rn_last = 1 AND price IS NOT NULL THEN block END) AS closeBlock,
        MAX(CASE WHEN rn_last = 1 AND price IS NOT NULL THEN log_index END) AS closeLogIndex
      FROM pts
      GROUP BY pair, hour
      ORDER BY pair ASC, hour ASC
    `);

    // Wrap bulk inserts in a single transaction for speed during backfill.
    // INSERT OR IGNORE reports changes=0 for a row the PK already holds, which
    // is how the genuinely-new ids the interface promises are collected.
    this.insertManyTx = db.transaction((swaps: Swap[]) => {
      const inserted: string[] = [];
      for (const s of swaps) {
        if (this.insertStmt.run(s).changes > 0) inserted.push(s.id);
      }
      return inserted;
    });
  }

  public insert(swap: Swap): void {
    this.insertStmt.run(swap);
  }

  public insertMany(swaps: Swap[]): string[] {
    return swaps.length > 0 ? this.insertManyTx(swaps) : [];
  }

  public recentByPair(pair: string, limit: number): Swap[] {
    return (this.recentByPairStmt.all(pair.toLowerCase(), limit) as SwapRow[]).map(toSwap);
  }

  /**
   * `minUsd` filters dust in SQL for the same reason the Postgres path does —
   * the Live Feed fetches exactly what it renders. Built ad hoc rather than as
   * a prepared statement: this is the rollback path, not the hot path, and four
   * floor values times two window shapes is not worth eight cached statements.
   */
  public recent(limit: number, sinceTs?: number, minUsd?: number): Swap[] {
    if (minUsd != null && minUsd > 0) {
      const where = sinceTs != null ? "WHERE ts >= ? AND amount_usd >= ?" : "WHERE amount_usd >= ?";
      const params = sinceTs != null ? [sinceTs, minUsd, limit] : [minUsd, limit];
      return (
        this.db
          .prepare(`SELECT * FROM swaps ${where} ORDER BY ts DESC, log_index DESC LIMIT ?`)
          .all(...params) as SwapRow[]
      ).map(toSwap);
    }
    if (sinceTs != null) {
      return (this.recentSinceStmt.all(sinceTs, limit) as SwapRow[]).map(toSwap);
    }
    return (this.recentStmt.all(limit) as SwapRow[]).map(toSwap);
  }

  public recentByWallet(wallet: string, limit: number): Swap[] {
    const w = wallet.toLowerCase();
    const lim = Math.max(1, Math.min(limit, 1000));
    return (this.recentByWalletStmt.all(w, lim, w, lim, lim) as SwapRow[]).map(toSwap);
  }

  /** Swaps in the inclusive [fromBlock, toBlock] window, chain order. */
  public listByBlockRange(fromBlock: number, toBlock: number): Swap[] {
    return (this.byBlockRangeStmt.all(fromBlock, toBlock) as SwapRow[]).map(toSwap);
  }

  /** See ISwapRepository.priceTrail (same SQL shape as the Postgres twin). */
  public priceTrail(
    pair: string,
    span: { readonly lookbackFromTs: number; readonly fromTs: number; readonly toTs: number },
    opts: { readonly minNative: number; readonly before: number; readonly limit: number },
  ): PriceTrailRow[] {
    const p = pair.toLowerCase();
    const before = this.priceTrailBeforeStmt.all(
      p,
      span.lookbackFromTs,
      span.fromTs,
      opts.minNative,
      opts.before,
    ) as PriceTrailRow[];
    const inSpan = this.priceTrailSpanStmt.all(
      p,
      span.fromTs,
      span.toTs,
      opts.minNative,
      opts.limit,
    ) as PriceTrailRow[];
    return [...before.reverse(), ...inSpan];
  }

  public candles(
    pair: string,
    intervalSec: number,
    from: number,
    to: number,
  ): Array<
    Candle & { openBlock: number; openLogIndex: number; closeBlock: number; closeLogIndex: number }
  > {
    const interval = Math.max(1, Math.floor(intervalSec));
    const rows = this.candlesStmt.all({
      pair: pair.toLowerCase(),
      interval,
      from,
      to,
    }) as Array<{
      time: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      openBlock: number;
      openLogIndex: number;
      closeBlock: number;
      closeLogIndex: number;
    }>;
    return rows.map((r) => ({
      time: r.time,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      openBlock: r.openBlock,
      openLogIndex: r.openLogIndex,
      closeBlock: r.closeBlock,
      closeLogIndex: r.closeLogIndex,
    }));
  }

  public windowStats(sinceTs: number): Map<string, PairWindowStats> {
    const rows = this.windowStmt.all({ since: sinceTs }) as Array<{
      pair: string;
      volumeUsd: number;
      volumeNative: number;
      txCount: number;
      priceOpen: number | null;
      priceClose: number | null;
    }>;
    const out = new Map<string, PairWindowStats>();
    for (const r of rows) out.set(r.pair, r);
    return out;
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }

  public pruneOlderThan(ts: number): number {
    return this.pruneStmt.run(ts).changes;
  }

  /** Delete up to `limit` swaps older than `ts` in one bounded transaction. */
  public pruneOlderThanChunk(ts: number, limit: number): number {
    return this.pruneChunkStmt.run(ts, limit).changes;
  }

  public distinctPairs(): string[] {
    const rows = this.distinctPairsStmt.all() as Array<{ pair: string }>;
    return rows.map((r) => r.pair);
  }

  public activityRows(
    pair: string,
    sinceTs: number,
  ): Array<{
    ts: number;
    amount0In: string;
    amount1In: string;
    amount0Out: string;
    amount1Out: string;
    amountUsd: number | null;
    amountNative: number | null;
    price: number | null;
    priceUsd: number | null;
    sender: string;
    recipient: string;
  }> {
    const rows = this.activityRowsStmt.all(pair.toLowerCase(), sinceTs) as Array<{
      ts: number;
      amount0_in: string;
      amount1_in: string;
      amount0_out: string;
      amount1_out: string;
      amount_usd: number | null;
      amount_native: number | null;
      price: number | null;
      price_usd: number | null;
      sender: string;
      recipient: string;
    }>;
    return rows.map((r) => ({
      ts: r.ts,
      amount0In: r.amount0_in,
      amount1In: r.amount1_in,
      amount0Out: r.amount0_out,
      amount1Out: r.amount1_out,
      amountUsd: r.amount_usd,
      amountNative: r.amount_native,
      price: r.price,
      priceUsd: r.price_usd,
      sender: r.sender,
      recipient: r.recipient,
    }));
  }

  /**
   * DexScreener-shaped stats for one pair across four nested windows, aggregated
   * in SQLite (no per-row JS materialization — replaces scanning 100k+ rows into
   * objects on every request). `cutoffs` are the window start timestamps, longest
   * last (e.g. [now-5m, now-1h, now-6h, now-24h]); `baseIsToken0` sets which token's
   * net flow classifies a buy. Open/close prices are indexed LIMIT-1 seeks.
   */
  public pairWindowStats(
    pair: string,
    cutoffs: readonly [number, number, number, number],
    baseIsToken0: boolean,
  ): {
    lastTs: number;
    windows: Array<{
      volumeUsd: number;
      volumeNative: number;
      txns: number;
      buys: number;
      sells: number;
      buyVolumeUsd: number;
      sellVolumeUsd: number;
      makers: number;
      openPrice: number | null;
      closePrice: number | null;
    }>;
  } {
    const p = pair.toLowerCase();
    const stmt = baseIsToken0 ? this.windowStatsBase0Stmt : this.windowStatsBase1Stmt;
    const agg = stmt.get({
      pair: p,
      w0: cutoffs[0],
      w1: cutoffs[1],
      w2: cutoffs[2],
      w3: cutoffs[3],
    }) as Record<string, number | null>;

    const windows = cutoffs.map((cut, i) => {
      const open = (this.firstPriceStmt.get(p, cut) as { px: number } | undefined)?.px ?? null;
      const close = (this.lastPriceStmt.get(p, cut) as { px: number } | undefined)?.px ?? null;
      return {
        volumeUsd: agg[`vusd${i}`] ?? 0,
        volumeNative: agg[`vnat${i}`] ?? 0,
        txns: agg[`txns${i}`] ?? 0,
        buys: agg[`buys${i}`] ?? 0,
        sells: agg[`sells${i}`] ?? 0,
        buyVolumeUsd: agg[`bvusd${i}`] ?? 0,
        sellVolumeUsd: agg[`svusd${i}`] ?? 0,
        makers: agg[`makers${i}`] ?? 0,
        openPrice: open,
        closePrice: close,
      };
    });

    return { lastTs: agg.lastTs ?? 0, windows };
  }

  /**
   * Single-window buy/sell activity for a pair, aggregated in SQL (buyers/sellers
   * are DISTINCT wallet counts). `baseIsToken0` sets buy orientation.
   */
  public pairActivityStats(
    pair: string,
    sinceTs: number,
    baseIsToken0: boolean,
  ): {
    buys: number;
    sells: number;
    buyVolumeUsd: number;
    sellVolumeUsd: number;
    buyers: number;
    sellers: number;
  } {
    const stmt = baseIsToken0 ? this.activityStatsBase0Stmt : this.activityStatsBase1Stmt;
    const r = stmt.get({ pair: pair.toLowerCase(), since: sinceTs }) as {
      buys: number | null;
      sells: number | null;
      buyVolumeUsd: number | null;
      sellVolumeUsd: number | null;
      buyers: number | null;
      sellers: number | null;
    };
    return {
      buys: r.buys ?? 0,
      sells: r.sells ?? 0,
      buyVolumeUsd: r.buyVolumeUsd ?? 0,
      sellVolumeUsd: r.sellVolumeUsd ?? 0,
      buyers: r.buyers ?? 0,
      sellers: r.sellers ?? 0,
    };
  }

  public swapTimeBounds(): { minTs: number; maxTs: number } | null {
    const row = this.boundsStmt.get() as { minTs: number | null; maxTs: number | null };
    if (row.minTs == null || row.maxTs == null) return null;
    return { minTs: row.minTs, maxTs: row.maxTs };
  }

  public hourlyBuckets(
    from: number,
    to: number,
  ): Array<{
    pair: string;
    hour: number;
    volumeUsd: number;
    volumeNative: number;
    txCount: number;
    priceOpen: number | null;
    priceClose: number | null;
    openBlock: number | null;
    openLogIndex: number | null;
    closeBlock: number | null;
    closeLogIndex: number | null;
  }> {
    return this.hourlyStmt.all({ from, to }) as Array<{
      pair: string;
      hour: number;
      volumeUsd: number;
      volumeNative: number;
      txCount: number;
      priceOpen: number | null;
      priceClose: number | null;
      openBlock: number | null;
      openLogIndex: number | null;
      closeBlock: number | null;
      closeLogIndex: number | null;
    }>;
  }
}
