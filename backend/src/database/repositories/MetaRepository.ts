import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { IMetaRepository } from "../../interfaces";

/**
 * Tiny key/value store for indexer bookkeeping (last processed block, etc.)
 * over the shared SQLite `meta` table. Async-shaped to satisfy the
 * {@link IMetaRepository} contract; the DB work itself is synchronous
 * (better-sqlite3), so this adds no real latency.
 *
 * On `DEX_DB_BACKEND=postgres` deployments this class no longer backs
 * `repos.meta` (the Postgres `dex_meta` table does — see PgDexRepositories);
 * it remains the migration SOURCE, the explorer-on-SQLite watermark store, and
 * the rollback target.
 */
export class MetaRepository implements IMetaRepository {
  private readonly getStmt: Statement;
  private readonly setStmt: Statement;
  private readonly allStmt: Statement;

  constructor(db: SqliteDatabase) {
    this.getStmt = db.prepare(`SELECT value FROM meta WHERE key = ?`);
    this.setStmt = db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    this.allStmt = db.prepare(`SELECT key, value FROM meta`);
  }

  public async get(key: string): Promise<string | undefined> {
    return this.getSync(key);
  }

  public async set(key: string, value: string): Promise<void> {
    this.setStmt.run(key, value);
  }

  public async getNumber(key: string): Promise<number | undefined> {
    const raw = this.getSync(key);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isNaN(n) ? undefined : n;
  }

  public async setNumber(key: string, value: number): Promise<void> {
    await this.set(key, String(value));
  }

  /** Synchronous point read (internal + explorer adapter fast path). */
  public getSync(key: string): string | undefined {
    const row = this.getStmt.get(key) as { value: string } | undefined;
    return row?.value;
  }

  /**
   * Every row in the table — the one-time `dex_meta` migration's read side
   * (deliberately NOT part of {@link IMetaRepository}; nothing else needs it).
   */
  public allRows(): Array<{ key: string; value: string }> {
    return this.allStmt.all() as Array<{ key: string; value: string }>;
  }
}
