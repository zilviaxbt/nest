import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { StoredLog } from "../../../types";

interface LogRow {
  tx_hash: string;
  log_index: number;
  block_number: number;
  ts: number;
  address: string;
  topic0: string | null;
  topic1: string | null;
  topic2: string | null;
  topic3: string | null;
  data: string;
  event_name: string | null;
  decoded: string | null;
  decoder: string | null;
}

function toLog(r: LogRow): StoredLog {
  return {
    txHash: r.tx_hash,
    logIndex: r.log_index,
    blockNumber: r.block_number,
    ts: r.ts,
    address: r.address,
    topic0: r.topic0,
    topic1: r.topic1,
    topic2: r.topic2,
    topic3: r.topic3,
    data: r.data,
    eventName: r.event_name,
    decoded: r.decoded,
    decoder: r.decoder,
  };
}

/** SQLite-backed log store. Raw topics/data always retained even when decoding fails. */
export class LogRepository {
  private readonly insertStmt: Statement;
  private readonly byTxStmt: Statement;
  private readonly pruneChunkStmt: Statement;
  private readonly insertManyTx: (rows: StoredLog[]) => void;

  constructor(db: SqliteDatabase) {
    this.insertStmt = db.prepare(`
      INSERT OR IGNORE INTO logs
        (tx_hash, log_index, block_number, ts, address, topic0, topic1, topic2, topic3,
         data, event_name, decoded, decoder)
      VALUES
        (@txHash, @logIndex, @blockNumber, @ts, @address, @topic0, @topic1, @topic2, @topic3,
         @data, @eventName, @decoded, @decoder)
    `);
    this.byTxStmt = db.prepare(`SELECT * FROM logs WHERE tx_hash = ? ORDER BY log_index ASC`);
    // Bounded prune: delete at most `limit` old rows per call so a huge backlog
    // doesn't block the thread in one transaction. The subquery seeks via
    // idx_logs_ts; the delete hits rowids (the PK is composite).
    this.pruneChunkStmt = db.prepare(
      `DELETE FROM logs WHERE rowid IN (SELECT rowid FROM logs WHERE ts < ? LIMIT ?)`,
    );
    this.insertManyTx = db.transaction((rows: StoredLog[]) => {
      for (const r of rows) this.insertStmt.run(r);
    });
  }

  public upsertMany(logs: StoredLog[]): void {
    if (logs.length) this.insertManyTx(logs);
  }

  public byTx(hash: string): StoredLog[] {
    return (this.byTxStmt.all(hash.toLowerCase()) as LogRow[]).map(toLog);
  }

  /** Delete up to `limit` logs older than `ts` in one bounded transaction. */
  public pruneOlderThanChunk(ts: number, limit: number): number {
    return this.pruneChunkStmt.run(ts, limit).changes;
  }
}
