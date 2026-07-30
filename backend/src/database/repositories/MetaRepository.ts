import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { IMetaRepository } from "../../interfaces";

/** Tiny key/value store for indexer bookkeeping (last processed block, etc.). */
export class MetaRepository implements IMetaRepository {
  private readonly getStmt: Statement;
  private readonly setStmt: Statement;

  constructor(db: SqliteDatabase) {
    this.getStmt = db.prepare(`SELECT value FROM meta WHERE key = ?`);
    this.setStmt = db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
  }

  public get(key: string): string | undefined {
    const row = this.getStmt.get(key) as { value: string } | undefined;
    return row?.value;
  }

  public set(key: string, value: string): void {
    this.setStmt.run(key, value);
  }

  public getNumber(key: string): number | undefined {
    const raw = this.get(key);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isNaN(n) ? undefined : n;
  }

  public setNumber(key: string, value: number): void {
    this.set(key, String(value));
  }
}
