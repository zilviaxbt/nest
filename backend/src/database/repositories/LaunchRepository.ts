import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { Launch } from "../../types";

interface LaunchRow {
  token: string;
  deployer: string;
  pool: string;
  pair_token: string;
  factory: string;
  block: number;
  ts: number;
  tx_hash: string;
  initial_buy_amount: string;
  first_seen_ms: number | null;
}

function toLaunch(row: LaunchRow): Launch {
  return {
    token: row.token,
    deployer: row.deployer,
    pool: row.pool,
    pairToken: row.pair_token,
    factory: row.factory,
    block: row.block,
    ts: row.ts,
    txHash: row.tx_hash,
    initialBuyAmount: row.initial_buy_amount,
    firstSeenMs: row.first_seen_ms ?? null,
  };
}

/** SQLite-backed launch store (idempotent by token address). */
export class LaunchRepository {
  private readonly db: SqliteDatabase;
  private readonly upsertStmt: Statement;
  private readonly insertIfAbsentStmt: Statement;
  private readonly getStmt: Statement;
  private readonly listStmt: Statement;
  private readonly countStmt: Statement;
  private readonly byBlockRangeStmt: Statement;

  constructor(db: SqliteDatabase) {
    this.db = db;
    this.upsertStmt = db.prepare(`
      INSERT INTO launches (token, deployer, pool, pair_token, factory, block, ts, tx_hash, initial_buy_amount, first_seen_ms)
      VALUES (@token, @deployer, @pool, @pairToken, @factory, @block, @ts, @txHash, @initialBuyAmount, @firstSeenMs)
      ON CONFLICT(token) DO UPDATE SET
        pool = excluded.pool,
        pair_token = excluded.pair_token,
        deployer = excluded.deployer,
        factory = excluded.factory
    `);
    // Synthesized (pair-discovery) path: never overwrite a TokenLaunched row.
    this.insertIfAbsentStmt = db.prepare(`
      INSERT INTO launches (token, deployer, pool, pair_token, factory, block, ts, tx_hash, initial_buy_amount, first_seen_ms)
      VALUES (@token, @deployer, @pool, @pairToken, @factory, @block, @ts, @txHash, @initialBuyAmount, @firstSeenMs)
      ON CONFLICT(token) DO NOTHING
    `);
    this.getStmt = db.prepare(`SELECT * FROM launches WHERE token = ?`);
    this.listStmt = db.prepare(`SELECT * FROM launches ORDER BY ts DESC, block DESC LIMIT ?`);
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM launches`);
    // Alerts evaluator launch-stream window (idx_launches_block) — chain order.
    this.byBlockRangeStmt = db.prepare(
      `SELECT * FROM launches WHERE block >= ? AND block <= ? ORDER BY block ASC, ts ASC`,
    );
  }

  /**
   * `firstSeenMs` is stamped here, at the write, when the caller has not
   * supplied one — the detection receipt is OUR observation time, and on the
   * upsert path it only lands via INSERT (the DO UPDATE branch deliberately
   * leaves it alone, so a later correction never moves the receipt).
   */
  private bind(launch: Launch): Launch & { firstSeenMs: number } {
    return { ...launch, firstSeenMs: launch.firstSeenMs ?? Date.now() };
  }

  public upsert(launch: Launch): void {
    this.upsertStmt.run(this.bind(launch));
  }

  public insertIfAbsent(launch: Launch): void {
    this.insertIfAbsentStmt.run(this.bind(launch));
  }

  /** LaunchImageJob queue — see ILaunchRepository (Pg is the live twin). */
  public listImageScanQueue(limit: number): Launch[] {
    const rows = this.db
      .prepare(
        `SELECT l.* FROM launches l
           JOIN tokens t ON t.address = lower(l.token)
          WHERE l.image_scan_ts IS NULL
            AND (t.logo_url IS NULL OR t.logo_url = '')
            AND length(l.tx_hash) = 66
          ORDER BY l.block DESC
          LIMIT ?`,
      )
      .all(Math.max(1, Math.min(500, limit))) as LaunchRow[];
    return rows.map(toLaunch);
  }

  /** Final calldata-scan verdict stamp. */
  public markImageScanned(token: string, ts: number): void {
    this.db.prepare(`UPDATE launches SET image_scan_ts = ? WHERE token = ?`).run(ts, token);
  }

  /** One deployer's launches, newest first. */
  public listByDeployer(deployer: string, limit: number): Launch[] {
    const rows = this.db
      .prepare(`SELECT * FROM launches WHERE deployer = ? ORDER BY ts DESC LIMIT ?`)
      .all(deployer.toLowerCase(), Math.max(1, Math.min(500, limit))) as LaunchRow[];
    return rows.map(toLaunch);
  }

  /** Recent launches by block time — the detection-receipt stats window. */
  public listSince(sinceTs: number, limit: number): Launch[] {
    const rows = this.db
      .prepare(`SELECT * FROM launches WHERE ts >= ? ORDER BY ts DESC LIMIT ?`)
      .all(sinceTs, Math.max(1, Math.min(5000, limit))) as LaunchRow[];
    return rows.map(toLaunch);
  }

  public get(token: string): Launch | undefined {
    const row = this.getStmt.get(token.toLowerCase()) as LaunchRow | undefined;
    return row ? toLaunch(row) : undefined;
  }

  public list(limit = 100): Launch[] {
    return (this.listStmt.all(limit) as LaunchRow[]).map(toLaunch);
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }

  /** Launches with fromBlock <= block <= toBlock, in chain order (block ASC). */
  public listByBlockRange(fromBlock: number, toBlock: number): Launch[] {
    return (this.byBlockRangeStmt.all(fromBlock, toBlock) as LaunchRow[]).map(toLaunch);
  }

  /** Launches from any of `factories` (lowercased) at or after `sinceTs`. */
  public countByFactorySince(factories: readonly string[], sinceTs: number): number {
    if (factories.length === 0) return 0;
    // Prepared per call: the IN list's arity varies with the registry entry.
    const placeholders = factories.map(() => "?").join(",");
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM launches WHERE ts >= ? AND factory IN (${placeholders})`)
      .get(sinceTs, ...factories.map((f) => f.toLowerCase())) as { c: number };
    return row.c;
  }
}
