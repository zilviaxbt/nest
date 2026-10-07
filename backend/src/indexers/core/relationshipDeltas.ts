import type { RelTransferAgg, RelTxAgg } from "../../database/repositories/explorer";
import type { AddressRelationship, StoredTokenTransfer, StoredTransaction } from "../../types";

/**
 * Nest Maps edge arithmetic, shared by RelationshipAggregator (which reads
 * stored rows back through aggregateTxRange / aggregateTransferRange) and
 * CoreIndexer (which, since Explorer Plan A PR-2, applies the edges of rows it
 * does not store because they are past retention, from the decoded block, in
 * the window's own transaction). Pure: no I/O.
 *
 * Both paths end in the same per-(src, dst) delta: the aggregate rows of a
 * range folded into one AddressRelationship each, native value as
 * BigInt(Math.round(the double-precision sum)), exactly as aggregateRange has
 * always computed it. aggregateTxRows and aggregateTransferRows produce those
 * aggregate rows from decoded rows the way the two range queries compute them
 * from stored ones. The one thing neither side pins is the order the doubles
 * are summed in (the database's scan order, here block then transaction
 * order), so a per-pair sum of amounts that a double cannot hold exactly may
 * round differently in its last bits, as it already does between the sweep's
 * chunks and the hooks' runs today.
 */

/**
 * Per-(from, to) transaction aggregates over `txs`, as aggregateTxRange's SQL
 * computes them: rows with a `to` only, one row per transaction hash (the
 * table's key; a later copy replaces an earlier one, as the upsert does),
 * success/fail by status 1/0 (null counts as neither), calls where the input
 * is not the empty `0x`, native value summed as doubles, first and last ts.
 */
export function aggregateTxRows(txs: Iterable<StoredTransaction>): RelTxAgg[] {
  const byHash = new Map<string, StoredTransaction>();
  for (const t of txs) byHash.set(t.hash, t);
  const groups = new Map<string, RelTxAgg>();
  for (const t of byHash.values()) {
    if (t.to === null || t.to === undefined) continue;
    const key = `${t.from}|${t.to}`;
    let g = groups.get(key);
    if (!g) {
      g = { src: t.from, dst: t.to, tx: 0, success: 0, fail: 0, nativeVal: 0, calls: 0, firstTs: t.ts, lastTs: t.ts };
      groups.set(key, g);
    }
    g.tx += 1;
    if (t.status === 1) g.success += 1;
    else if (t.status === 0) g.fail += 1;
    if (t.input !== "0x") g.calls += 1;
    const value = Number(t.value);
    g.nativeVal = (g.nativeVal ?? 0) + (Number.isFinite(value) ? value : 0);
    if (t.ts < g.firstTs) g.firstTs = t.ts;
    if (t.ts > g.lastTs) g.lastTs = t.ts;
  }
  return [...groups.values()];
}

/**
 * Per-(from, to) token-transfer aggregates over `transfers`, as
 * aggregateTransferRange's SQL computes them: self-transfers excluded, one row
 * per (tx_hash, log_index) (the table's key; the first copy is kept, as the
 * insert keeps it), first and last ts.
 */
export function aggregateTransferRows(transfers: Iterable<StoredTokenTransfer>): RelTransferAgg[] {
  const seen = new Set<string>();
  const groups = new Map<string, RelTransferAgg>();
  for (const t of transfers) {
    const id = `${t.txHash}:${t.logIndex}`;
    if (seen.has(id)) continue;
    seen.add(id);
    if (t.from === t.to) continue;
    const key = `${t.from}|${t.to}`;
    let g = groups.get(key);
    if (!g) {
      g = { src: t.from, dst: t.to, tt: 0, firstTs: t.ts, lastTs: t.ts };
      groups.set(key, g);
    }
    g.tt += 1;
    if (t.ts < g.firstTs) g.firstTs = t.ts;
    if (t.ts > g.lastTs) g.lastTs = t.ts;
  }
  return [...groups.values()];
}

/**
 * Folds transaction and transfer aggregate rows into one additive
 * address_relationships delta per (src, dst): RelationshipAggregator's
 * aggregateRange arithmetic, unchanged. Rows without a destination are
 * skipped, as there.
 */
export class RelationshipDeltaAccumulator {
  private readonly deltas = new Map<string, AddressRelationship>();

  public get size(): number {
    return this.deltas.size;
  }

  public addTxAggs(rows: readonly RelTxAgg[]): void {
    for (const row of rows) {
      if (!row.dst) continue;
      const d = this.ensure(row.src, row.dst, row.firstTs, row.lastTs);
      d.txCount += row.tx;
      d.successCount += row.success;
      d.failCount += row.fail;
      d.contractCalls += row.calls;
      d.nativeValue = (BigInt(d.nativeValue) + BigInt(Math.round(row.nativeVal ?? 0))).toString();
    }
  }

  public addTransferAggs(rows: readonly RelTransferAgg[]): void {
    for (const row of rows) {
      if (!row.dst) continue;
      const d = this.ensure(row.src, row.dst, row.firstTs, row.lastTs);
      d.tokenTransferCount += row.tt;
    }
  }

  /** The deltas in first-seen order; applyDeltas sorts by its conflict key. */
  public toArray(): AddressRelationship[] {
    return [...this.deltas.values()];
  }

  private ensure(src: string, dst: string, firstTs: number, lastTs: number): AddressRelationship {
    const key = `${src}|${dst}`;
    let d = this.deltas.get(key);
    if (!d) {
      d = {
        src,
        dst,
        firstTs,
        lastTs,
        txCount: 0,
        successCount: 0,
        failCount: 0,
        nativeValue: "0",
        tokenTransferCount: 0,
        contractCalls: 0,
      };
      this.deltas.set(key, d);
    } else {
      d.firstTs = Math.min(d.firstTs, firstTs);
      d.lastTs = Math.max(d.lastTs, lastTs);
    }
    return d;
  }
}
