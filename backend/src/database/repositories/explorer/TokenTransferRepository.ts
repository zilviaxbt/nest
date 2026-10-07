import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { StoredTokenTransfer } from "../../../types";
import { type BalanceDelta, mergeBalanceDeltas, parseDeltaFloor } from "./balanceDeltas";
import { META_EXPLORER_DELTA_FLOOR_BLOCK } from "./IExplorerRepositories";

interface TransferRow {
  chain_id: number;
  tx_hash: string;
  log_index: number;
  block_number: number;
  ts: number;
  token: string;
  from_addr: string;
  to_addr: string;
  amount: string;
  decimals: number | null;
  symbol: string | null;
  name: string | null;
  is_mint: number;
  is_burn: number;
}

function toTransfer(r: TransferRow): StoredTokenTransfer {
  return {
    chainId: r.chain_id,
    txHash: r.tx_hash,
    logIndex: r.log_index,
    blockNumber: r.block_number,
    ts: r.ts,
    token: r.token,
    from: r.from_addr,
    to: r.to_addr,
    amount: r.amount,
    decimals: r.decimals,
    symbol: r.symbol,
    name: r.name,
    isMint: r.is_mint,
    isBurn: r.is_burn,
  };
}

export interface HolderBalance {
  address: string;
  balance: string;
}

/** SQLite-backed ERC-20 transfer store + derived holder balances. */
export class TokenTransferRepository {
  private readonly insertStmt: Statement;
  private readonly byTxStmt: Statement;
  private readonly byTokenStmt: Statement;
  private readonly byAddressStmt: Statement;
  private readonly byBlockRangeStmt: Statement;
  private readonly firstBlockInRangeStmt: Statement;
  private readonly countByTokenStmt: Statement;
  private readonly countStmt: Statement;
  private readonly pruneChunkStmt: Statement;
  private readonly balanceUpsertStmt: Statement;
  private readonly holdersStmt: Statement;
  private readonly walletTokensStmt: Statement;
  private readonly firstInboundStmt: Statement;
  private readonly holderCountStmt: Statement;
  private readonly balancesCountStmt: Statement;
  private readonly distinctTokensStmt: Statement;
  private readonly deleteBalancesForTokenStmt: Statement;
  private readonly balanceSeedForTokenStmt: Statement;
  private readonly seedTokenTx: (token: string) => void;
  private readonly insertManyTx: (rows: StoredTokenTransfer[]) => void;
  private readonly applyDeltasTx: (deltas: BalanceDelta[]) => void;
  private readonly metaInsertIfAbsentStmt: Statement;
  private readonly metaGetStmt: Statement;

  constructor(db: SqliteDatabase) {
    this.insertStmt = db.prepare(`
      INSERT OR IGNORE INTO token_transfers
        (chain_id, tx_hash, log_index, block_number, ts, token, from_addr, to_addr, amount,
         decimals, symbol, name, is_mint, is_burn)
      VALUES
        (@chainId, @txHash, @logIndex, @blockNumber, @ts, @token, @from, @to, @amount,
         @decimals, @symbol, @name, @isMint, @isBurn)
    `);
    this.byTxStmt = db.prepare(`SELECT * FROM token_transfers WHERE tx_hash = ? ORDER BY log_index ASC`);
    // Composite (block, logIndex) tuple cursor via OR expansion.
    // beforeLog = 0 reproduces the legacy bare-block
    // cursor exactly: (b < B OR (b = B AND l < 0)) ≡ b < B.
    this.byTokenStmt = db.prepare(`
      SELECT * FROM token_transfers
      WHERE token = @token
        AND (block_number < @before
             OR (block_number = @before AND log_index < @beforeLog))
      ORDER BY block_number DESC, log_index DESC LIMIT @limit
    `);
    this.byAddressStmt = db.prepare(`
      SELECT * FROM token_transfers
      WHERE (from_addr = @a OR to_addr = @a) AND (block_number, log_index) < (@before, @beforeLog)
      ORDER BY block_number DESC, log_index DESC LIMIT @limit
    `);
    // The alerts evaluator's stream tail: one bounded window per tick, oldest
    // first so event order is chain order.
    this.byBlockRangeStmt = db.prepare(`
      SELECT * FROM token_transfers
      WHERE block_number BETWEEN @from AND @to
      ORDER BY block_number ASC, log_index ASC
    `);
    this.firstBlockInRangeStmt = db.prepare(`
      SELECT block_number FROM token_transfers
      WHERE block_number BETWEEN @from AND @to
      ORDER BY block_number ASC LIMIT 1
    `);
    this.countByTokenStmt = db.prepare(`SELECT COUNT(*) AS c FROM token_transfers WHERE token = ?`);
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM token_transfers`);
    // Bounded prune: delete at most `limit` old rows per call so a huge backlog
    // doesn't block the thread in one transaction. The subquery seeks via
    // idx_tt_ts; the delete hits rowids (the PK is composite). token_balances
    // stay untouched: they absorbed each transfer's delta at insert time.
    this.pruneChunkStmt = db.prepare(
      `DELETE FROM token_transfers WHERE rowid IN (SELECT rowid FROM token_transfers WHERE ts < ? LIMIT ?)`,
    );
    // Incrementally maintained per-holder balance (mirrors the legacy sum(in)-sum(out)
    // REAL derivation). Applied per (token, address) delta inside applyDeltasTx.
    //
    // KNOWN LIMITATION, SQLite only: `balance` is REAL here, and raw uint256
    // amounts (18 decimals ⇒ ~19 digits) exceed a float's ~15 significant
    // digits, so this accumulation drifts — positive residue invents phantom
    // holdings, negative residue hides real ones behind `balance > 0`. The
    // Postgres path (the deployed backend, EXPLORER_DB_BACKEND=postgres) was
    // moved to exact NUMERIC + BigInt deltas; SQLite has no arbitrary-precision
    // numeric, so fixing it properly means TEXT bigint arithmetic in every
    // read. Left as-is deliberately rather than half-fixed: this path is dev/
    // legacy only. Do not promote it to production without closing this.
    this.balanceUpsertStmt = db.prepare(`
      INSERT INTO token_balances (token, address, balance)
      VALUES (@token, @address, @delta)
      ON CONFLICT(token, address) DO UPDATE SET balance = balance + excluded.balance
    `);
    // Top holders now read the materialized table via idx_token_balances_rank instead
    // of scanning every transfer for the token twice. `balance > 0` mirrors the old
    // HAVING clause (zero/negative pseudo-holders such as the mint source are hidden).
    this.holdersStmt = db.prepare(`
      SELECT address, balance FROM token_balances
      WHERE token = @token AND balance > 0
      ORDER BY balance DESC
      LIMIT @limit
    `);
    this.walletTokensStmt = db.prepare(`
      SELECT token AS address, balance FROM token_balances
      WHERE address = @address AND balance > 0
      ORDER BY balance DESC
      LIMIT @limit
    `);
    this.holderCountStmt = db.prepare(
      `SELECT COUNT(*) AS c FROM token_balances WHERE token = @token AND balance > 0`,
    );
    this.firstInboundStmt = db.prepare(`
      SELECT to_addr AS address, MIN(ts) AS ts, MIN(block_number) AS block_number
      FROM token_transfers
      WHERE token = @token AND to_addr != from_addr
      GROUP BY to_addr
      ORDER BY ts ASC
      LIMIT @limit
    `);
    this.balancesCountStmt = db.prepare(`SELECT COUNT(*) AS c FROM token_balances`);
    this.distinctTokensStmt = db.prepare(`SELECT DISTINCT token FROM token_transfers`);
    this.deleteBalancesForTokenStmt = db.prepare(`DELETE FROM token_balances WHERE token = @token`);
    // Seed one token's balances from its transfers (used by the chunked backfill).
    this.balanceSeedForTokenStmt = db.prepare(`
      INSERT INTO token_balances (token, address, balance)
      SELECT token, addr, SUM(delta) AS balance FROM (
        SELECT token, to_addr AS addr, CAST(amount AS REAL) AS delta FROM token_transfers WHERE token = @token
        UNION ALL
        SELECT token, from_addr AS addr, -CAST(amount AS REAL) AS delta FROM token_transfers WHERE token = @token
      )
      GROUP BY token, addr
    `);
    this.seedTokenTx = db.transaction((token: string) => {
      this.deleteBalancesForTokenStmt.run({ token });
      this.balanceSeedForTokenStmt.run({ token });
    });
    // The delta floor lives in the shared `meta` table on this same db handle
    // (the SQLite explorer rides the DEX file), like every explorer watermark.
    this.metaInsertIfAbsentStmt = db.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)`);
    this.metaGetStmt = db.prepare(`SELECT value FROM meta WHERE key = ?`);
    // Rows only — mirrors the Postgres path: which transfers feed balances is
    // CoreIndexer's decision (block novelty), applied via applyBalanceDeltas.
    this.insertManyTx = db.transaction((rows: StoredTokenTransfer[]) => {
      for (const r of rows) this.insertStmt.run(r);
    });
    this.applyDeltasTx = db.transaction((deltas: BalanceDelta[]) => {
      for (const d of deltas) {
        this.balanceUpsertStmt.run({ token: d.token, address: d.address, delta: Number(d.delta) });
      }
    });
  }

  /** Insert transfer rows (INSERT OR IGNORE on the PK); never touches token_balances. */
  public insertMany(transfers: StoredTokenTransfer[]): void {
    if (transfers.length) this.insertManyTx(transfers);
  }

  /**
   * Add deltas to token_balances, merged per (token, address) and in key
   * order like the Postgres writer. The column is REAL here (see the KNOWN
   * LIMITATION above): each merged BigInt delta is rounded once, at the end.
   */
  public applyBalanceDeltas(deltas: readonly BalanceDelta[]): void {
    const rows = mergeBalanceDeltas(deltas);
    if (rows.length) this.applyDeltasTx(rows);
  }

  /** Store the delta floor unless one is stored; returns the stored floor (first writer wins). */
  public seedDeltaFloor(block: number): { block: number; seeded: boolean } {
    if (!Number.isSafeInteger(block) || block < 0) {
      throw new Error(`refusing to seed explorer:delta_floor_block with ${block}`);
    }
    const seeded = this.metaInsertIfAbsentStmt.run(META_EXPLORER_DELTA_FLOOR_BLOCK, String(block)).changes > 0;
    if (seeded) return { block, seeded };
    const raw = (this.metaGetStmt.get(META_EXPLORER_DELTA_FLOOR_BLOCK) as { value: string } | undefined)?.value;
    const stored = parseDeltaFloor(raw);
    if (stored === undefined) throw new Error("explorer:delta_floor_block vanished while being seeded");
    return { block: stored, seeded };
  }

  /**
   * One-time (idempotent) rebuild of token_balances from all stored transfers,
   * done one token at a time in short transactions. Short lock windows let the
   * rebuild interleave with live ingestion instead of holding one multi-second
   * write lock (which loses to the poller under contention). Runs in the indexer
   * role only, gated by a meta flag; a partial run just re-runs next start.
   * Each per-token write retries briefly on SQLITE_BUSY.
   */
  public backfillBalances(): number {
    const tokens = (this.distinctTokensStmt.all() as Array<{ token: string }>).map((r) => r.token);
    for (const token of tokens) {
      let attempt = 0;
      for (;;) {
        try {
          this.seedTokenTx(token);
          break;
        } catch (err) {
          const busy = err instanceof Error && /database is locked|SQLITE_BUSY/i.test(err.message);
          if (!busy || attempt >= 5) throw err;
          attempt += 1;
        }
      }
    }
    return (this.balancesCountStmt.get() as { c: number }).c;
  }

  public byTx(hash: string): StoredTokenTransfer[] {
    return (this.byTxStmt.all(hash.toLowerCase()) as TransferRow[]).map(toTransfer);
  }

  /**
   * A token's transfers, newest first. The cursor is a (block, logIndex)
   * tuple: `beforeLogIndex` 0 (the default) degrades to the legacy bare-block
   * `block_number < beforeBlock` semantics, so old callers page identically.
   */
  public byToken(
    token: string,
    limit: number,
    beforeBlock = Number.MAX_SAFE_INTEGER,
    beforeLogIndex = 0,
  ): StoredTokenTransfer[] {
    return (
      this.byTokenStmt.all({
        token: token.toLowerCase(),
        before: beforeBlock,
        beforeLog: beforeLogIndex,
        limit,
      }) as TransferRow[]
    ).map(toTransfer);
  }

  public byAddress(address: string, limit: number, beforeBlock = Number.MAX_SAFE_INTEGER, beforeLogIndex = 0): StoredTokenTransfer[] {
    return (
      this.byAddressStmt.all({ a: address.toLowerCase(), before: beforeBlock, beforeLog: beforeLogIndex, limit }) as TransferRow[]
    ).map(toTransfer);
  }

  /** Transfers in the inclusive [fromBlock, toBlock] window, chain order. */
  public byBlockRange(fromBlock: number, toBlock: number): StoredTokenTransfer[] {
    return (this.byBlockRangeStmt.all({ from: fromBlock, to: toBlock }) as TransferRow[]).map(
      toTransfer,
    );
  }

  /** Lowest block in [fromBlock, toBlock] holding a transfer row, or null. */
  public firstBlockInRange(fromBlock: number, toBlock: number): number | null {
    const row = this.firstBlockInRangeStmt.get({ from: fromBlock, to: toBlock }) as
      | { block_number: number }
      | undefined;
    return row ? row.block_number : null;
  }

  public countByToken(token: string): number {
    return (this.countByTokenStmt.get(token.toLowerCase()) as { c: number }).c;
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }

  /**
   * Derived top holders for a token, read from the materialized token_balances
   * table (indexed lookup). Balances are REAL/approximate for very large raw
   * amounts; treat them as best-effort display values, not exact accounting.
   */
  public topHolders(token: string, limit: number): HolderBalance[] {
    const rows = this.holdersStmt.all({ token: token.toLowerCase(), limit }) as Array<{
      address: string;
      balance: number;
    }>;
    return rows.map((r) => ({ address: r.address, balance: String(Math.round(r.balance)) }));
  }

  /** Number of positive-balance holders for a token (indexed count, no row materialization). */
  public holderCount(token: string): number {
    return (this.holderCountStmt.get({ token: token.toLowerCase() }) as { c: number }).c;
  }

  /** ERC-20 tokens with a positive balance for a wallet address. */
  public walletTokens(address: string, limit: number): HolderBalance[] {
    const rows = this.walletTokensStmt.all({ address: address.toLowerCase(), limit }) as Array<{
      address: string;
      balance: number;
    }>;
    return rows.map((r) => ({ address: r.address, balance: String(Math.round(r.balance)) }));
  }

  /** Earliest inbound transfer of `token` per recipient. */
  public firstInboundByToken(
    token: string,
    limit: number,
  ): Array<{ address: string; ts: number; blockNumber: number }> {
    const rows = this.firstInboundStmt.all({ token: token.toLowerCase(), limit }) as Array<{
      address: string;
      ts: number;
      block_number: number;
    }>;
    return rows.map((r) => ({
      address: r.address,
      ts: r.ts,
      blockNumber: r.block_number,
    }));
  }

  /** Delete up to `limit` transfers older than `ts` in one bounded transaction. */
  public pruneOlderThanChunk(ts: number, limit: number): number {
    return this.pruneChunkStmt.run(ts, limit).changes;
  }
}
