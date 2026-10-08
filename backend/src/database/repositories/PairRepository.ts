import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { Pair, PairVersion } from "../../types";
import { LIST_BY_QUOTE_LIMIT } from "./PgDexRepositories";

interface PairRow {
  address: string;
  token0: string;
  token1: string;
  factory: string;
  created_block: number;
  reserve0: string;
  reserve1: string;
  version: string;
  sqrt_price_x96: string | null;
  fee_tier: number | null;
  pool_id: string | null;
  last_block: number;
  last_ts: number;
}

function toPair(row: PairRow): Pair {
  return {
    address: row.address,
    token0: row.token0,
    token1: row.token1,
    factory: row.factory,
    createdBlock: row.created_block,
    reserve0: row.reserve0,
    reserve1: row.reserve1,
    version: (row.version as PairVersion) ?? "v2",
    sqrtPriceX96: row.sqrt_price_x96 ?? null,
    feeTier: row.fee_tier ?? null,
    poolId: row.pool_id ?? null,
    lastBlock: row.last_block,
    lastTs: row.last_ts,
  };
}

/** SQLite-backed pair store. */
export class PairRepository {
  private readonly upsertStmt: Statement;
  private readonly fillFactoryStmt: Statement;
  private readonly getStmt: Statement;
  private readonly updateReservesStmt: Statement;
  private readonly updateV3StateStmt: Statement;
  private readonly updateSqrtPriceStmt: Statement;
  private readonly listStmt: Statement;
  private readonly recentlyActiveStmt: Statement;
  private readonly deepestByQuoteStmt: Statement;
  private readonly byTokenStmt: Statement;
  private readonly byQuoteStmt: Statement;
  private readonly countStmt: Statement;

  constructor(private readonly db: SqliteDatabase) {
    this.upsertStmt = db.prepare(`
      INSERT INTO pairs (address, token0, token1, factory, created_block, reserve0, reserve1, version, sqrt_price_x96, fee_tier, pool_id, last_block, last_ts)
      VALUES (@address, @token0, @token1, @factory, @createdBlock, @reserve0, @reserve1, @version, @sqrtPriceX96, @feeTier, @poolId, @lastBlock, @lastTs)
      ON CONFLICT(address) DO UPDATE SET
        fee_tier = COALESCE(pairs.fee_tier, excluded.fee_tier),
        pool_id = COALESCE(pairs.pool_id, excluded.pool_id)
      WHERE pairs.token0 = excluded.token0 AND pairs.token1 = excluded.token1
        AND pairs.factory = excluded.factory AND pairs.version = excluded.version
        AND (pairs.pool_id IS NULL OR pairs.pool_id IS excluded.pool_id)
    `);
    // The one identity change: a missing factory, from that factory's own PairCreated.
    this.fillFactoryStmt = db.prepare(`
      UPDATE pairs SET factory = @factory
      WHERE address = @address AND factory = '' AND version = 'v2' AND token0 = @token0 AND token1 = @token1
    `);
    this.getStmt = db.prepare(`SELECT * FROM pairs WHERE address = ?`);
    this.updateReservesStmt = db.prepare(`
      UPDATE pairs SET reserve0 = @reserve0, reserve1 = @reserve1, last_block = @lastBlock, last_ts = @lastTs
      WHERE address = @address AND @lastBlock >= last_block
    `);
    // Refreshes full V3 state (price + balances) — used by the state refresher.
    this.updateV3StateStmt = db.prepare(`
      UPDATE pairs SET sqrt_price_x96 = @sqrtPriceX96, reserve0 = @reserve0, reserve1 = @reserve1,
        last_block = @lastBlock, last_ts = @lastTs
      WHERE address = @address AND @lastBlock >= last_block
    `);
    // Updates only the V3 spot price (cheap, applied on every swap in-order).
    this.updateSqrtPriceStmt = db.prepare(`
      UPDATE pairs SET sqrt_price_x96 = @sqrtPriceX96, last_block = @lastBlock, last_ts = @lastTs
      WHERE address = @address AND @lastBlock >= last_block
    `);
    this.listStmt = db.prepare(`SELECT * FROM pairs ORDER BY created_block DESC LIMIT ?`);
    this.recentlyActiveStmt = db.prepare(`SELECT * FROM pairs WHERE version = ? ORDER BY last_ts DESC LIMIT ?`);
    // Reserves are decimal TEXT without leading zeros, so ordering by length and
    // then bytewise is numeric order (the Postgres twin orders the same way).
    this.deepestByQuoteStmt = db.prepare(`
      SELECT * FROM pairs
      WHERE version = @version AND (token0 = @quote OR token1 = @quote)
      ORDER BY length(CASE WHEN token0 = @quote THEN reserve0 ELSE reserve1 END) DESC,
        (CASE WHEN token0 = @quote THEN reserve0 ELSE reserve1 END) DESC
      LIMIT @limit
    `);
    // Cap results — WETH alone has tens of thousands of pools; loading them all
    // for every price walk freezes the Nest event loop for minutes.
    this.byTokenStmt = db.prepare(`
      SELECT * FROM pairs
      WHERE token0 = ? OR token1 = ?
      ORDER BY last_ts DESC
      LIMIT 128
    `);
    // Effectively-uncapped variant for building screener listings, where every
    // pool quoted in a listed asset (e.g. WETH) must be considered — not just
    // recent ones. The default is the shared LIST_BY_QUOTE_LIMIT memory guard,
    // kept far above the pair population (see PgDexRepositories for why).
    this.byQuoteStmt = db.prepare(`
      SELECT * FROM pairs
      WHERE token0 = @quote OR token1 = @quote
      ORDER BY last_ts DESC
      LIMIT @limit
    `);
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM pairs`);
  }

  public upsert(pair: Pair): void {
    // better-sqlite3 requires every named param present — poolId is optional
    // on the model (v2/v3 rows never carry one).
    this.upsertStmt.run({ ...pair, poolId: pair.poolId ?? null });
  }

  public fillMissingFactory(address: string, token0: string, token1: string, factory: string): boolean {
    const result = this.fillFactoryStmt.run({
      address: address.toLowerCase(),
      token0: token0.toLowerCase(),
      token1: token1.toLowerCase(),
      factory: factory.toLowerCase(),
    });
    return result.changes > 0;
  }

  public get(address: string): Pair | undefined {
    const row = this.getStmt.get(address.toLowerCase()) as PairRow | undefined;
    return row ? toPair(row) : undefined;
  }

  /** Batch point-get keyed by (lowercased) address. In-process SQLite has no
   *  per-query round trip, so a prepared point-get per address is already the
   *  batched form here (the Postgres backend uses one `= ANY($1)` query). */
  public getMany(addresses: string[]): Map<string, Pair> {
    const out = new Map<string, Pair>();
    for (const addr of new Set(addresses.map((a) => a.toLowerCase()))) {
      const row = this.getStmt.get(addr) as PairRow | undefined;
      if (row) out.set(row.address, toPair(row));
    }
    return out;
  }

  public updateReserves(
    address: string,
    reserve0: string,
    reserve1: string,
    block: number,
    ts: number,
  ): void {
    this.updateReservesStmt.run({ address: address.toLowerCase(), reserve0, reserve1, lastBlock: block, lastTs: ts });
  }

  public updateV3State(
    address: string,
    sqrtPriceX96: string,
    reserve0: string,
    reserve1: string,
    block: number,
    ts: number,
  ): void {
    this.updateV3StateStmt.run({
      address: address.toLowerCase(),
      sqrtPriceX96,
      reserve0,
      reserve1,
      lastBlock: block,
      lastTs: ts,
    });
  }

  public updateSqrtPrice(address: string, sqrtPriceX96: string, block: number, ts: number): void {
    this.updateSqrtPriceStmt.run({ address: address.toLowerCase(), sqrtPriceX96, lastBlock: block, lastTs: ts });
  }

  public list(limit = 1000): Pair[] {
    return (this.listStmt.all(limit) as PairRow[]).map(toPair);
  }

  /** Twin of PgDexRepositories.listRecentlyActive. */
  public listRecentlyActive(version: PairVersion, limit: number): Pair[] {
    return (this.recentlyActiveStmt.all(version, limit) as PairRow[]).map(toPair);
  }

  /** Twin of PgDexRepositories.listDeepestByQuote. */
  public listDeepestByQuote(version: PairVersion, quote: string, limit: number): Pair[] {
    return (this.deepestByQuoteStmt.all({ version, quote: quote.toLowerCase(), limit }) as PairRow[]).map(toPair);
  }

  public listByToken(token: string): Pair[] {
    const t = token.toLowerCase();
    return (this.byTokenStmt.all(t, t) as PairRow[]).map(toPair);
  }

  public listByQuote(token: string, limit = LIST_BY_QUOTE_LIMIT): Pair[] {
    return (
      this.byQuoteStmt.all({ quote: token.toLowerCase(), limit }) as PairRow[]
    ).map(toPair);
  }

  /** Twin of PgDexRepositories.listStableCounterparties (rollback path). */
  public listStableCounterparties(
    token: string,
    stableSymbols: string[],
    stableAddresses: string[],
  ): Pair[] {
    const t = token.toLowerCase();
    const syms = stableSymbols.map((s) => s.toUpperCase());
    // Two steps, mirroring the Postgres twin: resolve symbol-matched stables
    // to concrete addresses, then probe pairs with plain IN lists. Prepared
    // per call — this is a cold path (once per native-USD TTL).
    const symRows =
      syms.length > 0
        ? (this.db
            .prepare(
              `SELECT address FROM tokens WHERE upper(symbol) IN (${syms.map(() => "?").join(",")})`,
            )
            .all(...syms) as Array<{ address: string }>)
        : [];
    const stables = [
      ...new Set([
        ...symRows.map((r) => r.address.toLowerCase()),
        ...stableAddresses.map((a) => a.toLowerCase()),
      ]),
    ];
    if (stables.length === 0) return [];
    const ph = stables.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM pairs
         WHERE (token0 = ? AND token1 IN (${ph}))
            OR (token1 = ? AND token0 IN (${ph}))
         ORDER BY created_block ASC
         LIMIT 2000`,
      )
      .all(t, ...stables, t, ...stables) as PairRow[];
    return rows.map(toPair);
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }
}
