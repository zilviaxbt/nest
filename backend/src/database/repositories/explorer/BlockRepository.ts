import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { StoredBlock } from "../../../types";

interface BlockRow {
  number: number;
  hash: string;
  parent_hash: string | null;
  ts: number;
  miner: string | null;
  gas_used: string;
  gas_limit: string;
  base_fee: string | null;
  tx_count: number;
  native_value: string;
  token_transfer_count: number;
  contract_deployments: number;
  failed_tx_count: number;
  indexed_at: number;
}

function toBlock(r: BlockRow): StoredBlock {
  return {
    number: r.number,
    hash: r.hash,
    parentHash: r.parent_hash,
    ts: r.ts,
    miner: r.miner,
    gasUsed: r.gas_used,
    gasLimit: r.gas_limit,
    baseFee: r.base_fee,
    txCount: r.tx_count,
    nativeValue: r.native_value,
    tokenTransferCount: r.token_transfer_count,
    contractDeployments: r.contract_deployments,
    failedTxCount: r.failed_tx_count,
    indexedAt: r.indexed_at,
  };
}

/** SQLite-backed store for indexed blocks. Writes are idempotent (upsert by number). */
export class BlockRepository {
  private readonly upsertStmt: Statement;
  private readonly byNumberStmt: Statement;
  private readonly byHashStmt: Statement;
  private readonly latestStmt: Statement;
  private readonly latestBeforeStmt: Statement;
  private readonly countStmt: Statement;
  private readonly maxStmt: Statement;
  private readonly minStmt: Statement;
  private readonly countInRangeStmt: Statement;
  private readonly existsStmt: Statement;
  private readonly upsertTx: (blocks: StoredBlock[]) => number[];

  constructor(db: SqliteDatabase) {
    this.upsertStmt = db.prepare(`
      INSERT INTO blocks
        (number, hash, parent_hash, ts, miner, gas_used, gas_limit, base_fee, tx_count,
         native_value, token_transfer_count, contract_deployments, failed_tx_count, indexed_at)
      VALUES
        (@number, @hash, @parentHash, @ts, @miner, @gasUsed, @gasLimit, @baseFee, @txCount,
         @nativeValue, @tokenTransferCount, @contractDeployments, @failedTxCount, @indexedAt)
      ON CONFLICT(number) DO UPDATE SET
        hash=excluded.hash, parent_hash=excluded.parent_hash, ts=excluded.ts, miner=excluded.miner,
        gas_used=excluded.gas_used, gas_limit=excluded.gas_limit, base_fee=excluded.base_fee,
        tx_count=excluded.tx_count, native_value=excluded.native_value,
        token_transfer_count=excluded.token_transfer_count,
        contract_deployments=excluded.contract_deployments,
        failed_tx_count=excluded.failed_tx_count, indexed_at=excluded.indexed_at
    `);
    this.byNumberStmt = db.prepare(`SELECT * FROM blocks WHERE number = ?`);
    this.byHashStmt = db.prepare(`SELECT * FROM blocks WHERE hash = ?`);
    this.latestStmt = db.prepare(`SELECT * FROM blocks ORDER BY number DESC LIMIT ?`);
    this.latestBeforeStmt = db.prepare(
      `SELECT * FROM blocks WHERE number < ? ORDER BY number DESC LIMIT ?`,
    );
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM blocks`);
    this.maxStmt = db.prepare(`SELECT MAX(number) AS n FROM blocks`);
    this.minStmt = db.prepare(`SELECT MIN(number) AS n FROM blocks`);
    this.countInRangeStmt = db.prepare(
      `SELECT COUNT(*) AS c FROM blocks WHERE number >= ? AND number <= ?`,
    );
    this.existsStmt = db.prepare(`SELECT 1 AS one FROM blocks WHERE number = ?`);
    this.upsertTx = db.transaction((blocks: StoredBlock[]) => {
      // Existence is probed inside the same transaction as the upsert (SQLite is
      // single-writer), so "no prior row" is an exact freshness signal.
      const novel: number[] = [];
      for (const b of blocks) {
        if (this.existsStmt.get(b.number) === undefined) novel.push(b.number);
        this.upsertStmt.run(b);
      }
      return novel;
    }) as (blocks: StoredBlock[]) => number[];
  }

  public upsert(block: StoredBlock): void {
    this.upsertStmt.run(block);
  }

  /**
   * Upsert blocks; returns the numbers that were genuinely new. See
   * IBlockRepository.upsertMany — additive address_stats counters gate on this.
   */
  public upsertMany(blocks: StoredBlock[]): number[] {
    return blocks.length ? this.upsertTx(blocks) : [];
  }

  public getByNumber(number: number): StoredBlock | undefined {
    const row = this.byNumberStmt.get(number) as BlockRow | undefined;
    return row ? toBlock(row) : undefined;
  }

  public getByHash(hash: string): StoredBlock | undefined {
    const row = this.byHashStmt.get(hash.toLowerCase()) as BlockRow | undefined;
    return row ? toBlock(row) : undefined;
  }

  public latest(limit: number, beforeNumber?: number): StoredBlock[] {
    const rows =
      beforeNumber != null
        ? (this.latestBeforeStmt.all(beforeNumber, limit) as BlockRow[])
        : (this.latestStmt.all(limit) as BlockRow[]);
    return rows.map(toBlock);
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }

  public maxNumber(): number | null {
    const row = this.maxStmt.get() as { n: number | null };
    return row.n;
  }

  public minNumber(): number | null {
    const row = this.minStmt.get() as { n: number | null };
    return row.n;
  }

  public countInRange(from: number, to: number): number {
    if (from > to) return 0;
    return (this.countInRangeStmt.get(from, to) as { c: number }).c;
  }
}
