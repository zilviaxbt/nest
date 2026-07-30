import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { StoredContractCreation } from "../../../types";

interface CcRow {
  address: string;
  creator: string;
  tx_hash: string;
  block_number: number;
  ts: number;
  bytecode_hash: string | null;
  is_proxy: number;
  implementation: string | null;
}

function toCc(r: CcRow): StoredContractCreation {
  return {
    address: r.address,
    creator: r.creator,
    txHash: r.tx_hash,
    blockNumber: r.block_number,
    ts: r.ts,
    bytecodeHash: r.bytecode_hash,
    isProxy: r.is_proxy,
    implementation: r.implementation,
  };
}

/** SQLite-backed contract creation store. */
export class ContractCreationRepository {
  private readonly upsertStmt: Statement;
  private readonly getStmt: Statement;
  private readonly byCreatorStmt: Statement;
  private readonly countStmt: Statement;
  private readonly unresolvedStmt: Statement;
  private readonly setResolvedStmt: Statement;
  private readonly upsertManyTx: (rows: StoredContractCreation[]) => void;

  constructor(db: SqliteDatabase) {
    this.upsertStmt = db.prepare(`
      INSERT INTO contract_creations
        (address, creator, tx_hash, block_number, ts, bytecode_hash, is_proxy, implementation)
      VALUES
        (@address, @creator, @txHash, @blockNumber, @ts, @bytecodeHash, @isProxy, @implementation)
      ON CONFLICT(address) DO UPDATE SET
        bytecode_hash=COALESCE(excluded.bytecode_hash, contract_creations.bytecode_hash),
        is_proxy=excluded.is_proxy,
        implementation=COALESCE(excluded.implementation, contract_creations.implementation)
    `);
    this.getStmt = db.prepare(`SELECT * FROM contract_creations WHERE address = ?`);
    this.byCreatorStmt = db.prepare(
      `SELECT * FROM contract_creations WHERE creator = ? ORDER BY block_number DESC LIMIT ?`,
    );
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM contract_creations`);
    this.unresolvedStmt = db.prepare(
      `SELECT * FROM contract_creations WHERE bytecode_hash IS NULL ORDER BY block_number DESC LIMIT ?`,
    );
    this.setResolvedStmt = db.prepare(
      `UPDATE contract_creations
       SET bytecode_hash = @bytecodeHash, is_proxy = @isProxy, implementation = @implementation
       WHERE address = @address`,
    );
    this.upsertManyTx = db.transaction((rows: StoredContractCreation[]) => {
      for (const r of rows) this.upsertStmt.run(r);
    });
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }

  /** Contracts whose bytecode hash has not been resolved yet (newest first). */
  public unresolved(limit: number): StoredContractCreation[] {
    return (this.unresolvedStmt.all(limit) as CcRow[]).map(toCc);
  }

  /**
   * Record the resolved bytecode hash / proxy status for a contract. A non-null
   * `bytecodeHash` (use "" for empty/self-destructed code) marks the row resolved
   * so the background enricher stops revisiting it.
   */
  public setResolved(
    address: string,
    bytecodeHash: string,
    isProxy: number,
    implementation: string | null,
  ): void {
    this.setResolvedStmt.run({
      address: address.toLowerCase(),
      bytecodeHash,
      isProxy,
      implementation,
    });
  }

  public upsert(cc: StoredContractCreation): void {
    this.upsertStmt.run(cc);
  }

  public upsertMany(rows: StoredContractCreation[]): void {
    if (rows.length) this.upsertManyTx(rows);
  }

  public get(address: string): StoredContractCreation | undefined {
    const row = this.getStmt.get(address.toLowerCase()) as CcRow | undefined;
    return row ? toCc(row) : undefined;
  }

  public byCreator(creator: string, limit: number): StoredContractCreation[] {
    return (this.byCreatorStmt.all(creator.toLowerCase(), limit) as CcRow[]).map(toCc);
  }
}
