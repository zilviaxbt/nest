import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { AddressRelationship } from "../../../types";

interface RelRow {
  src: string;
  dst: string;
  first_ts: number;
  last_ts: number;
  tx_count: number;
  success_count: number;
  fail_count: number;
  native_value: string;
  token_transfer_count: number;
  contract_calls: number;
}

function toRel(r: RelRow): AddressRelationship {
  return {
    src: r.src,
    dst: r.dst,
    firstTs: r.first_ts,
    lastTs: r.last_ts,
    txCount: r.tx_count,
    successCount: r.success_count,
    failCount: r.fail_count,
    nativeValue: r.native_value,
    tokenTransferCount: r.token_transfer_count,
    contractCalls: r.contract_calls,
  };
}

function addBig(a: string, b: string): string {
  try {
    return (BigInt(a || "0") + BigInt(b || "0")).toString();
  } catch {
    return a || "0";
  }
}

/**
 * Directional counterparty relationships. Accumulated by the RelationshipAggregator
 * from normalized transfers/transactions. Deltas are additive; the aggregator
 * advances a watermark and never reprocesses a block range, so accumulation stays
 * correct without double counting.
 */
export class RelationshipRepository {
  private readonly getStmt: Statement;
  private readonly putStmt: Statement;
  private readonly outboundStmt: Statement;
  private readonly inboundStmt: Statement;
  private readonly countStmt: Statement;
  private readonly countAllStmt: Statement;
  private readonly applyTx: (deltas: AddressRelationship[]) => void;

  constructor(db: SqliteDatabase) {
    this.getStmt = db.prepare(`SELECT * FROM address_relationships WHERE src = ? AND dst = ?`);
    this.putStmt = db.prepare(`
      INSERT INTO address_relationships
        (src, dst, first_ts, last_ts, tx_count, success_count, fail_count, native_value,
         token_transfer_count, contract_calls)
      VALUES
        (@src, @dst, @firstTs, @lastTs, @txCount, @successCount, @failCount, @nativeValue,
         @tokenTransferCount, @contractCalls)
      ON CONFLICT(src, dst) DO UPDATE SET
        first_ts=@firstTs, last_ts=@lastTs, tx_count=@txCount, success_count=@successCount,
        fail_count=@failCount, native_value=@nativeValue,
        token_transfer_count=@tokenTransferCount, contract_calls=@contractCalls
    `);
    this.outboundStmt = db.prepare(
      `SELECT * FROM address_relationships WHERE src = ? ORDER BY tx_count DESC LIMIT ?`,
    );
    this.inboundStmt = db.prepare(
      `SELECT * FROM address_relationships WHERE dst = ? ORDER BY tx_count DESC LIMIT ?`,
    );
    this.countStmt = db.prepare(`
      SELECT COUNT(*) AS c FROM (
        SELECT dst AS peer FROM address_relationships WHERE src = @a
        UNION
        SELECT src AS peer FROM address_relationships WHERE dst = @a
      )
    `);
    this.countAllStmt = db.prepare(`SELECT COUNT(*) AS c FROM address_relationships`);
    this.applyTx = db.transaction((deltas: AddressRelationship[]) => {
      for (const d of deltas) {
        const existing = this.getStmt.get(d.src, d.dst) as RelRow | undefined;
        const merged: AddressRelationship = existing
          ? {
              src: d.src,
              dst: d.dst,
              firstTs: Math.min(existing.first_ts || d.firstTs, d.firstTs),
              lastTs: Math.max(existing.last_ts, d.lastTs),
              txCount: existing.tx_count + d.txCount,
              successCount: existing.success_count + d.successCount,
              failCount: existing.fail_count + d.failCount,
              nativeValue: addBig(existing.native_value, d.nativeValue),
              tokenTransferCount: existing.token_transfer_count + d.tokenTransferCount,
              contractCalls: existing.contract_calls + d.contractCalls,
            }
          : d;
        this.putStmt.run(merged);
      }
    });
  }

  /** Accumulate a batch of relationship deltas (idempotent per aggregation watermark). */
  public applyDeltas(deltas: AddressRelationship[]): void {
    if (deltas.length) this.applyTx(deltas);
  }

  public outbound(address: string, limit: number): AddressRelationship[] {
    return (this.outboundStmt.all(address.toLowerCase(), limit) as RelRow[]).map(toRel);
  }

  public inbound(address: string, limit: number): AddressRelationship[] {
    return (this.inboundStmt.all(address.toLowerCase(), limit) as RelRow[]).map(toRel);
  }

  public countCounterparties(address: string): number {
    return (this.countStmt.get({ a: address.toLowerCase() }) as { c: number }).c;
  }

  /** Total directional relationship edges stored (for ops metrics). */
  public count(): number {
    return (this.countAllStmt.get() as { c: number }).c;
  }
}
