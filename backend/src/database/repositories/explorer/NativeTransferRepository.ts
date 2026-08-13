import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { StoredNativeTransfer } from "../../../types";

interface NtRow {
  tx_hash: string;
  block_number: number;
  ts: number;
  from_addr: string;
  to_addr: string;
  value: string;
  is_internal: number;
}

function toNt(r: NtRow): StoredNativeTransfer {
  return {
    txHash: r.tx_hash,
    blockNumber: r.block_number,
    ts: r.ts,
    from: r.from_addr,
    to: r.to_addr,
    value: r.value,
    isInternal: r.is_internal,
  };
}

/** SQLite-backed store for top-level native (ETH) transfers. */
export class NativeTransferRepository {
  private readonly insertStmt: Statement;
  private readonly byTxStmt: Statement;
  private readonly byAddressStmt: Statement;
  private readonly byBlockRangeStmt: Statement;
  private readonly countStmt: Statement;
  private readonly pruneChunkStmt: Statement;
  private readonly insertManyTx: (rows: StoredNativeTransfer[]) => void;

  constructor(db: SqliteDatabase) {
    this.insertStmt = db.prepare(`
      INSERT OR IGNORE INTO native_transfers
        (tx_hash, block_number, ts, from_addr, to_addr, value, is_internal)
      VALUES
        (@txHash, @blockNumber, @ts, @from, @to, @value, @isInternal)
    `);
    this.byTxStmt = db.prepare(`SELECT * FROM native_transfers WHERE tx_hash = ?`);
    this.byAddressStmt = db.prepare(`
      SELECT * FROM native_transfers
      WHERE (from_addr = @a OR to_addr = @a) AND block_number < @before
      ORDER BY block_number DESC LIMIT @limit
    `);
    // The alerts evaluator's stream tail: one bounded window per tick, oldest
    // first so event order is chain order.
    this.byBlockRangeStmt = db.prepare(`
      SELECT * FROM native_transfers
      WHERE block_number BETWEEN @from AND @to
      ORDER BY block_number ASC
    `);
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM native_transfers`);
    // Bounded prune: delete at most `limit` old rows per call so a huge backlog
    // doesn't block the thread in one transaction. The subquery seeks via
    // idx_nt_ts; the delete hits rowids.
    this.pruneChunkStmt = db.prepare(
      `DELETE FROM native_transfers WHERE rowid IN (SELECT rowid FROM native_transfers WHERE ts < ? LIMIT ?)`,
    );
    this.insertManyTx = db.transaction((rows: StoredNativeTransfer[]) => {
      for (const r of rows) this.insertStmt.run(r);
    });
  }

  public upsertMany(rows: StoredNativeTransfer[]): void {
    if (rows.length) this.insertManyTx(rows);
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }

  public byTx(hash: string): StoredNativeTransfer | undefined {
    const row = this.byTxStmt.get(hash.toLowerCase()) as NtRow | undefined;
    return row ? toNt(row) : undefined;
  }

  public byAddress(address: string, limit: number, beforeBlock = Number.MAX_SAFE_INTEGER): StoredNativeTransfer[] {
    return (
      this.byAddressStmt.all({ a: address.toLowerCase(), before: beforeBlock, limit }) as NtRow[]
    ).map(toNt);
  }

  /** Transfers in the inclusive [fromBlock, toBlock] window, chain order. */
  public byBlockRange(fromBlock: number, toBlock: number): StoredNativeTransfer[] {
    return (this.byBlockRangeStmt.all({ from: fromBlock, to: toBlock }) as NtRow[]).map(toNt);
  }

  /** Delete up to `limit` transfers older than `ts` in one bounded transaction. */
  public pruneOlderThanChunk(ts: number, limit: number): number {
    return this.pruneChunkStmt.run(ts, limit).changes;
  }
}
