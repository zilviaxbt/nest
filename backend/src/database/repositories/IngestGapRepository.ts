import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { IngestGap, IngestGapSummary } from "../../interfaces";

interface GapRow {
  from_block: number;
  to_block: number;
  created_ts: number;
}

function toGap(row: GapRow): IngestGap {
  return { fromBlock: row.from_block, toBlock: row.to_block, createdTs: row.created_ts };
}

/**
 * SQLite-backed store of skipped live-tail block ranges (LogPoller skip-ahead)
 * awaiting replay. Rows are deleted once GapReplayer drains them; `advance`
 * persists chunked progress so a restart resumes mid-gap. INSERT OR IGNORE on
 * the (from_block, to_block) key makes re-recording after a crash between
 * "record gap" and "rewrite watermark" collapse instead of piling up. A gap
 * that keeps failing past the replayer's attempt cap is `park`ed (kept but
 * hidden from list()) so one poison range cannot wedge the whole drain loop.
 */
export class IngestGapRepository {
  private readonly recordStmt: Statement;
  private readonly listStmt: Statement;
  private readonly advanceStmt: Statement;
  private readonly deleteStmt: Statement;
  private readonly parkStmt: Statement;
  private readonly countStmt: Statement;
  private readonly summaryStmt: Statement;

  constructor(db: SqliteDatabase) {
    this.recordStmt = db.prepare(`
      INSERT OR IGNORE INTO ingest_gaps (from_block, to_block, created_ts)
      VALUES (@fromBlock, @toBlock, @createdTs)
    `);
    this.listStmt = db.prepare(
      `SELECT * FROM ingest_gaps WHERE status = 'pending' ORDER BY from_block ASC, to_block ASC`,
    );
    this.advanceStmt = db.prepare(
      `UPDATE ingest_gaps SET from_block = ? WHERE from_block = ? AND to_block = ?`,
    );
    this.deleteStmt = db.prepare(`DELETE FROM ingest_gaps WHERE from_block = ? AND to_block = ?`);
    this.parkStmt = db.prepare(
      `UPDATE ingest_gaps SET status = 'parked' WHERE from_block = ? AND to_block = ?`,
    );
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM ingest_gaps`);
    this.summaryStmt = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
        COALESCE(SUM(CASE WHEN status = 'parked' THEN 1 ELSE 0 END), 0) AS parked,
        COALESCE(SUM(CASE WHEN status = 'pending' THEN to_block - from_block + 1 ELSE 0 END), 0) AS pending_blocks,
        MIN(CASE WHEN status = 'pending' THEN from_block END) AS oldest
      FROM ingest_gaps
    `);
  }

  public record(gap: IngestGap): void {
    this.recordStmt.run(gap);
  }

  public list(): IngestGap[] {
    return (this.listStmt.all() as GapRow[]).map(toGap);
  }

  public advance(fromBlock: number, toBlock: number, newFromBlock: number): void {
    this.advanceStmt.run(newFromBlock, fromBlock, toBlock);
  }

  public delete(fromBlock: number, toBlock: number): void {
    this.deleteStmt.run(fromBlock, toBlock);
  }

  public park(fromBlock: number, toBlock: number): void {
    this.parkStmt.run(fromBlock, toBlock);
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }

  public summary(): IngestGapSummary {
    const r = this.summaryStmt.get() as {
      pending: number;
      parked: number;
      pending_blocks: number;
      oldest: number | null;
    };
    return {
      pending: r.pending,
      parked: r.parked,
      pendingBlocks: r.pending_blocks,
      oldestPendingFrom: r.oldest,
    };
  }
}
