import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { StoredTransaction } from "../../../types";

interface TxRow {
  hash: string;
  block_number: number;
  block_hash: string | null;
  ts: number;
  tx_index: number;
  from_addr: string;
  to_addr: string | null;
  created_contract: string | null;
  nonce: number | null;
  value: string;
  gas: string | null;
  gas_price: string | null;
  max_fee: string | null;
  max_priority_fee: string | null;
  tx_type: number | null;
  input: string;
  method_selector: string | null;
  method_name: string | null;
  status: number | null;
  gas_used: string | null;
  effective_gas_price: string | null;
  fee: string | null;
  log_count: number;
  token_transfer_count: number;
  category: string | null;
  error: string | null;
}

function toTx(r: TxRow): StoredTransaction {
  return {
    hash: r.hash,
    blockNumber: r.block_number,
    blockHash: r.block_hash,
    ts: r.ts,
    txIndex: r.tx_index,
    from: r.from_addr,
    to: r.to_addr,
    createdContract: r.created_contract,
    nonce: r.nonce,
    value: r.value,
    gas: r.gas,
    gasPrice: r.gas_price,
    maxFee: r.max_fee,
    maxPriorityFee: r.max_priority_fee,
    txType: r.tx_type,
    input: r.input,
    methodSelector: r.method_selector,
    methodName: r.method_name,
    status: r.status,
    gasUsed: r.gas_used,
    effectiveGasPrice: r.effective_gas_price,
    fee: r.fee,
    logCount: r.log_count,
    tokenTransferCount: r.token_transfer_count,
    category: r.category,
    error: r.error,
  };
}

export type TxDirection = "from" | "to" | "all";

/** Receipt-derived fields backfilled by the enricher for one transaction. */
export interface TxReceiptData {
  hash: string;
  /**
   * The block the stored row sits in (the block whose receipts these are).
   * Postgres updates through `block_number = blockNumber AND hash = ...`, so
   * a partitioned table is updated one partition at a time; this SQLite
   * store matches on hash alone and ignores it.
   */
  blockNumber: number;
  status: number | null;
  gasUsed: string | null;
  effectiveGasPrice: string | null;
  fee: string | null;
}

/** SQLite-backed transaction store. Idempotent upsert by hash. */
export class TransactionRepository {
  private readonly upsertStmt: Statement;
  private readonly getStmt: Statement;
  private readonly latestStmt: Statement;
  private readonly latestBeforeStmt: Statement;
  private readonly byBlockStmt: Statement;
  private readonly byFromStmt: Statement;
  private readonly byToStmt: Statement;
  private readonly byAllStmt: Statement;
  private readonly countStmt: Statement;
  private readonly countForAddrStmt: Statement;
  private readonly countMissingReceiptsStmt: Statement;
  private readonly blocksMissingReceiptsStmt: Statement;
  private readonly setReceiptStmt: Statement;
  private readonly pruneChunkStmt: Statement;
  private readonly upsertManyTx: (rows: StoredTransaction[]) => void;
  private readonly setReceiptManyTx: (rows: TxReceiptData[]) => void;

  constructor(db: SqliteDatabase) {
    this.upsertStmt = db.prepare(`
      INSERT INTO transactions
        (hash, block_number, block_hash, ts, tx_index, from_addr, to_addr, created_contract, nonce,
         value, gas, gas_price, max_fee, max_priority_fee, tx_type, input, method_selector, method_name,
         status, gas_used, effective_gas_price, fee, log_count, token_transfer_count, category, error)
      VALUES
        (@hash, @blockNumber, @blockHash, @ts, @txIndex, @from, @to, @createdContract, @nonce,
         @value, @gas, @gasPrice, @maxFee, @maxPriorityFee, @txType, @input, @methodSelector, @methodName,
         @status, @gasUsed, @effectiveGasPrice, @fee, @logCount, @tokenTransferCount, @category, @error)
      ON CONFLICT(hash) DO UPDATE SET
        block_number=excluded.block_number, block_hash=excluded.block_hash, ts=excluded.ts,
        tx_index=excluded.tx_index, to_addr=excluded.to_addr, created_contract=excluded.created_contract,
        -- Receipt-only fields are COALESCEd so the fast (log-based) ingest path,
        -- which writes them as NULL, never clobbers values already backfilled by
        -- the receipt enricher when a block is re-ingested.
        status=COALESCE(excluded.status, status),
        gas_used=COALESCE(excluded.gas_used, gas_used),
        effective_gas_price=COALESCE(excluded.effective_gas_price, effective_gas_price),
        fee=COALESCE(excluded.fee, fee),
        log_count=excluded.log_count, token_transfer_count=excluded.token_transfer_count,
        category=excluded.category, error=excluded.error, method_name=excluded.method_name
    `);
    this.getStmt = db.prepare(`SELECT * FROM transactions WHERE hash = ?`);
    this.latestStmt = db.prepare(
      `SELECT * FROM transactions ORDER BY block_number DESC, tx_index DESC LIMIT ?`,
    );
    this.latestBeforeStmt = db.prepare(
      `SELECT * FROM transactions WHERE (block_number, tx_index) < (?, ?) ORDER BY block_number DESC, tx_index DESC LIMIT ?`,
    );
    this.byBlockStmt = db.prepare(
      `SELECT * FROM transactions WHERE block_number = ? ORDER BY tx_index ASC LIMIT ?`,
    );
    this.byFromStmt = db.prepare(
      `SELECT * FROM transactions WHERE from_addr = ? AND (block_number, tx_index) < (?, ?) ORDER BY block_number DESC, tx_index DESC LIMIT ?`,
    );
    this.byToStmt = db.prepare(
      `SELECT * FROM transactions WHERE to_addr = ? AND (block_number, tx_index) < (?, ?) ORDER BY block_number DESC, tx_index DESC LIMIT ?`,
    );
    this.byAllStmt = db.prepare(`
      SELECT * FROM transactions
      WHERE (from_addr = @a OR to_addr = @a) AND (block_number, tx_index) < (@before, @beforeTxIndex)
      ORDER BY block_number DESC, tx_index DESC LIMIT @limit
    `);
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM transactions`);
    this.countForAddrStmt = db.prepare(
      `SELECT COUNT(*) AS c FROM transactions WHERE from_addr = ? OR to_addr = ?`,
    );
    // A tx is "un-enriched" (missing receipt data) iff gas_used IS NULL — the
    // fast log-based ingest path leaves it null. Backed by idx_tx_unenriched.
    this.countMissingReceiptsStmt = db.prepare(
      `SELECT COUNT(*) AS c FROM transactions WHERE gas_used IS NULL`,
    );
    this.blocksMissingReceiptsStmt = db.prepare(
      `SELECT DISTINCT block_number FROM transactions WHERE gas_used IS NULL ORDER BY block_number DESC LIMIT ?`,
    );
    this.setReceiptStmt = db.prepare(
      `UPDATE transactions SET status=@status, gas_used=@gasUsed, effective_gas_price=@effectiveGasPrice, fee=@fee WHERE hash=@hash`,
    );
    // Bounded prune: delete at most `limit` old rows per call so a huge backlog
    // doesn't block the thread in one transaction. The subquery seeks via
    // idx_tx_ts; the delete hits rowids.
    this.pruneChunkStmt = db.prepare(
      `DELETE FROM transactions WHERE rowid IN (SELECT rowid FROM transactions WHERE ts < ? LIMIT ?)`,
    );
    this.upsertManyTx = db.transaction((rows: StoredTransaction[]) => {
      for (const r of rows) this.upsertStmt.run(r);
    });
    this.setReceiptManyTx = db.transaction((rows: TxReceiptData[]) => {
      for (const r of rows) this.setReceiptStmt.run(r);
    });
  }

  public upsert(tx: StoredTransaction): void {
    this.upsertStmt.run(tx);
  }

  public upsertMany(txs: StoredTransaction[]): void {
    if (txs.length) this.upsertManyTx(txs);
  }

  public get(hash: string): StoredTransaction | undefined {
    const row = this.getStmt.get(hash.toLowerCase()) as TxRow | undefined;
    return row ? toTx(row) : undefined;
  }

  public latest(limit: number, beforeBlock?: number, beforeTxIndex = 0): StoredTransaction[] {
    const rows =
      beforeBlock != null
        ? (this.latestBeforeStmt.all(beforeBlock, beforeTxIndex, limit) as TxRow[])
        : (this.latestStmt.all(limit) as TxRow[]);
    return rows.map(toTx);
  }

  public byBlock(blockNumber: number, limit = 1000): StoredTransaction[] {
    return (this.byBlockStmt.all(blockNumber, limit) as TxRow[]).map(toTx);
  }

  public byAddress(
    address: string,
    direction: TxDirection,
    limit: number,
    beforeBlock = Number.MAX_SAFE_INTEGER,
    beforeTxIndex = 0,
  ): StoredTransaction[] {
    const a = address.toLowerCase();
    if (direction === "from") return (this.byFromStmt.all(a, beforeBlock, beforeTxIndex, limit) as TxRow[]).map(toTx);
    if (direction === "to") return (this.byToStmt.all(a, beforeBlock, beforeTxIndex, limit) as TxRow[]).map(toTx);
    return (this.byAllStmt.all({ a, before: beforeBlock, beforeTxIndex, limit }) as TxRow[]).map(toTx);
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }

  public countForAddress(address: string): number {
    const a = address.toLowerCase();
    return (this.countForAddrStmt.get(a, a) as { c: number }).c;
  }

  /** How many transactions still lack receipt data (gas used / fee / status). */
  public countMissingReceipts(): number {
    return (this.countMissingReceiptsStmt.get() as { c: number }).c;
  }

  /** Newest-first block numbers that still contain un-enriched transactions. */
  public blocksMissingReceipts(limit: number): number[] {
    return (this.blocksMissingReceiptsStmt.all(limit) as Array<{ block_number: number }>).map(
      (r) => r.block_number,
    );
  }

  /** Backfill receipt-derived fields for a batch of transactions (idempotent). */
  public setReceiptData(rows: TxReceiptData[]): void {
    if (rows.length) this.setReceiptManyTx(rows);
  }

  /** Delete up to `limit` transactions older than `ts` in one bounded transaction. */
  public pruneOlderThanChunk(ts: number, limit: number): number {
    return this.pruneChunkStmt.run(ts, limit).changes;
  }
}
