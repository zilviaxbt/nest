import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type {
  StoredNft1155Balance,
  StoredNft1155Transfer,
  StoredNftToken,
  StoredNftTransfer,
} from "../../../types";

/**
 * Addresses that terminate ownership. A token sent here is burned; its owner is
 * recorded honestly as the burn address, but burn addresses never count as
 * holders in collection stats.
 */
export const NFT_BURN_ADDRESSES = [
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dead",
] as const;

/** Aggregate shape for one ERC-721 collection contract. */
export interface NftCollectionStats {
  /** Distinct current owners, excluding burn addresses. */
  holderCount: number;
  /** Tokens ever tracked for the contract (burned tokens included). */
  tokenCount: number;
  /** Total ERC-721 transfers recorded for the contract. */
  transferCount: number;
}

/** Raw 4-topic Transfer log row read back for backfill derivation. */
export interface NftTransferLogRow {
  txHash: string;
  logIndex: number;
  blockNumber: number;
  ts: number;
  address: string;
  topic1: string | null;
  topic2: string | null;
  topic3: string | null;
}

/**
 * Raw TransferSingle/TransferBatch log row for 1155 backfill derivation.
 * Carries topic0 (to tell single from batch) and data (ids/values live there).
 */
export interface Nft1155LogRow {
  txHash: string;
  logIndex: number;
  blockNumber: number;
  ts: number;
  address: string;
  topic0: string | null;
  topic1: string | null;
  topic2: string | null;
  topic3: string | null;
  data: string;
}

/** Outcome of one 1155 transfer batch write (feeds caller-side logging). */
export interface Nft1155ApplyResult {
  /** Transfer legs genuinely inserted (the PK dedupes replays). */
  inserted: number;
  /**
   * Touched balance keys whose post-apply amount is negative. On the live
   * (forward-ordered) path this signals bad transfer data; during the backward
   * backfill walk it is an EXPECTED transient (a spend applied before its
   * mint), which is exactly why the stored sum is never clamped at write time
   * — clamping would break delta commutativity and fabricate balances.
   */
  negativeBalances: number;
}

/** One aggregated balance delta for a (contract, tokenId, owner) key. */
export interface Nft1155Delta {
  contract: string;
  tokenId: string;
  owner: string;
  delta: bigint;
  lastBlock: number;
  lastLogIndex: number;
  lastTs: number;
}

/**
 * Collapse transfer legs into one signed BigInt delta per
 * (contract, tokenId, owner) — required on Postgres, where a single
 * INSERT ... ON CONFLICT statement must not touch the same conflict target
 * twice; applied on both backends so semantics stay identical. Mints/burns
 * adjust one side only: a burn address never accrues 1155 balance rows (unlike
 * nft_tokens' honest-owner rule, additive balances for a sink are pure noise).
 * last* carry the newest (block, logIndex) that touched the key, for gallery
 * ordering. Unparseable amounts are skipped, never guessed.
 */
export function aggregate1155Deltas(rows: StoredNft1155Transfer[]): Nft1155Delta[] {
  const burn = new Set<string>(NFT_BURN_ADDRESSES);
  const deltas = new Map<string, Nft1155Delta>();
  const add = (owner: string, delta: bigint, r: StoredNft1155Transfer): void => {
    const key = `${r.contract}|${r.tokenId}|${owner}`;
    const cur = deltas.get(key);
    if (!cur) {
      deltas.set(key, {
        contract: r.contract,
        tokenId: r.tokenId,
        owner,
        delta,
        lastBlock: r.blockNumber,
        lastLogIndex: r.logIndex,
        lastTs: r.ts,
      });
      return;
    }
    cur.delta += delta;
    if (
      r.blockNumber > cur.lastBlock ||
      (r.blockNumber === cur.lastBlock && r.logIndex > cur.lastLogIndex)
    ) {
      cur.lastBlock = r.blockNumber;
      cur.lastLogIndex = r.logIndex;
      cur.lastTs = r.ts;
    }
  };
  for (const r of rows) {
    let amount: bigint;
    try {
      amount = BigInt(r.amount);
    } catch {
      continue;
    }
    if (amount === 0n) continue;
    if (!burn.has(r.to)) add(r.to, amount, r);
    if (!burn.has(r.from)) add(r.from, -amount, r);
  }
  // Keys that net to zero within the batch (mint+burn together, self-sends)
  // are KEPT: the zero-delta write still creates the balance row, so the token
  // stays honestly "tracked" in collection stats, and last* stays fresh.
  return [...deltas.values()];
}

/** Serve-side clamp: a negative raw sum must never leave the repository. */
function clampAmount(raw: string): string {
  return raw.startsWith("-") ? "0" : raw;
}

/**
 * Collapse a batch of transfers into one ownership write per (contract, tokenId),
 * keeping the transfer with the highest (blockNumber, logIndex) — the same
 * latest-wins coalescing rule the DEX side uses. Required on Postgres, where a
 * single INSERT ... ON CONFLICT statement must not touch the same conflict
 * target twice; applied on both backends so semantics stay identical.
 */
export function coalesceNftOwnership(rows: StoredNftTransfer[]): StoredNftTransfer[] {
  const latest = new Map<string, StoredNftTransfer>();
  for (const r of rows) {
    const key = `${r.contract}|${r.tokenId}`;
    const cur = latest.get(key);
    if (
      !cur ||
      r.blockNumber > cur.blockNumber ||
      (r.blockNumber === cur.blockNumber && r.logIndex >= cur.logIndex)
    ) {
      latest.set(key, r);
    }
  }
  return [...latest.values()];
}

interface TransferRow {
  tx_hash: string;
  log_index: number;
  block_number: number;
  ts: number;
  contract: string;
  token_id: string;
  from_addr: string;
  to_addr: string;
}

function toTransfer(r: TransferRow): StoredNftTransfer {
  return {
    txHash: r.tx_hash,
    logIndex: r.log_index,
    blockNumber: r.block_number,
    ts: r.ts,
    contract: r.contract,
    tokenId: r.token_id,
    from: r.from_addr,
    to: r.to_addr,
  };
}

interface TokenRow {
  contract: string;
  token_id: string;
  owner: string;
  last_block: number;
  last_log_index: number;
  last_ts: number;
  token_uri: string | null;
  image_url: string | null;
  metadata_fetched_ts: number | null;
}

function toToken(r: TokenRow): StoredNftToken {
  return {
    contract: r.contract,
    tokenId: r.token_id,
    owner: r.owner,
    lastBlock: r.last_block,
    lastLogIndex: r.last_log_index,
    lastTs: r.last_ts,
    tokenUri: r.token_uri,
    imageUrl: r.image_url,
    metadataFetchedTs: r.metadata_fetched_ts,
  };
}

interface Balance1155Row {
  contract: string;
  token_id: string;
  owner: string;
  amount: string;
  last_block: number;
  last_log_index: number;
  last_ts: number;
  token_uri: string | null;
  image_url: string | null;
  metadata_fetched_ts: number | null;
}

function toBalance1155(r: Balance1155Row): StoredNft1155Balance {
  return {
    contract: r.contract,
    tokenId: r.token_id,
    owner: r.owner,
    amount: clampAmount(r.amount),
    lastBlock: r.last_block,
    lastLogIndex: r.last_log_index,
    lastTs: r.last_ts,
    tokenUri: r.token_uri,
    imageUrl: r.image_url,
    metadataFetchedTs: r.metadata_fetched_ts,
  };
}

/**
 * SQLite-backed ERC-721 store: append-only nft_transfers plus a derived
 * nft_tokens ownership table maintained latest-wins by (block, log_index).
 * Every write is idempotent (INSERT OR IGNORE / guarded upsert), so live
 * re-ingest and backfill re-runs over the same logs are safe.
 */
export class NftRepository {
  private readonly db: SqliteDatabase;
  private readonly insertTransferStmt: Statement;
  private readonly ownerUpsertStmt: Statement;
  private readonly byContractStmt: Statement;
  private readonly tokensByOwnerStmt: Statement;
  private readonly countByOwnerStmt: Statement;
  private readonly getTokenStmt: Statement;
  private readonly setMetadataStmt: Statement;
  private readonly listImagePendingStmt: Statement;
  private readonly setImageStmt: Statement;
  private readonly listUriPendingStmt: Statement;
  private readonly listUriPendingForContractStmt: Statement;
  private readonly holderCountStmt: Statement;
  private readonly tokenCountStmt: Statement;
  private readonly transferCountStmt: Statement;
  private readonly hasActivityStmt: Statement;
  private readonly countStmt: Statement;
  private readonly logsInRangeStmt: Statement;
  private readonly upsertTx: (rows: StoredNftTransfer[]) => void;
  private readonly insert1155Stmt: Statement;
  private readonly balance1155RawStmt: Statement;
  private readonly balance1155UpsertStmt: Statement;
  private readonly holdings1155Stmt: Statement;
  private readonly count1155ByOwnerStmt: Statement;
  private readonly get1155BalanceStmt: Statement;
  private readonly set1155MetadataStmt: Statement;
  private readonly holder1155CountStmt: Statement;
  private readonly token1155CountStmt: Statement;
  private readonly transfer1155CountStmt: Statement;
  private readonly has1155ActivityStmt: Statement;
  private readonly count1155Stmt: Statement;
  private readonly count1155NegativeStmt: Statement;
  private readonly logs1155InRangeStmt: Statement;
  private readonly upsert1155Tx: (rows: StoredNft1155Transfer[]) => Nft1155ApplyResult;

  constructor(db: SqliteDatabase) {
    // Kept for the rare query built at call time (holdingsSummaryByOwner).
    this.db = db;
    this.insertTransferStmt = db.prepare(`
      INSERT OR IGNORE INTO nft_transfers
        (tx_hash, log_index, block_number, ts, contract, token_id, from_addr, to_addr)
      VALUES
        (@txHash, @logIndex, @blockNumber, @ts, @contract, @tokenId, @from, @to)
    `);
    // Latest-wins ownership: only a strictly newer (block, log_index) — or a
    // re-ingest of the exact same position — may overwrite the owner. Metadata
    // columns are untouched here so cached tokenURI survives ownership churn.
    this.ownerUpsertStmt = db.prepare(`
      INSERT INTO nft_tokens (contract, token_id, owner, last_block, last_log_index, last_ts)
      VALUES (@contract, @tokenId, @to, @blockNumber, @logIndex, @ts)
      ON CONFLICT(contract, token_id) DO UPDATE SET
        owner = excluded.owner,
        last_block = excluded.last_block,
        last_log_index = excluded.last_log_index,
        last_ts = excluded.last_ts
      WHERE excluded.last_block > nft_tokens.last_block
         OR (excluded.last_block = nft_tokens.last_block
             AND excluded.last_log_index >= nft_tokens.last_log_index)
    `);
    // Composite (block, logIndex) tuple cursor via OR expansion (SQLite has no
    // row-value comparison). beforeLog = 0 reproduces the legacy bare-block
    // cursor exactly: (b < B OR (b = B AND l < 0)) ≡ b < B.
    this.byContractStmt = db.prepare(`
      SELECT * FROM nft_transfers
      WHERE contract = @contract
        AND (block_number < @before
             OR (block_number = @before AND log_index < @beforeLog))
      ORDER BY block_number DESC, log_index DESC LIMIT @limit
    `);
    // "Newest acquired first" for wallet galleries (idx_nft_tokens_owner).
    this.tokensByOwnerStmt = db.prepare(`
      SELECT * FROM nft_tokens
      WHERE owner = @owner
      ORDER BY last_block DESC, last_log_index DESC
      LIMIT @limit OFFSET @offset
    `);
    this.countByOwnerStmt = db.prepare(`SELECT COUNT(*) AS c FROM nft_tokens WHERE owner = @owner`);
    this.getTokenStmt = db.prepare(
      `SELECT * FROM nft_tokens WHERE contract = @contract AND token_id = @tokenId`,
    );
    this.setMetadataStmt = db.prepare(`
      UPDATE nft_tokens
      SET token_uri = @tokenUri, image_url = @imageUrl, metadata_fetched_ts = @fetchedTs
      WHERE contract = @contract AND token_id = @tokenId
    `);
    // NftImageJob queue + writes: uri'd, imageless, attempt stale/never.
    this.listImagePendingStmt = db.prepare(`
      SELECT * FROM nft_tokens
      WHERE token_uri IS NOT NULL AND image_url IS NULL
        AND (image_checked_ts IS NULL OR image_checked_ts < @staleBefore)
      ORDER BY image_checked_ts ASC NULLS FIRST, last_ts DESC
      LIMIT @limit
    `);
    this.setImageStmt = db.prepare(`
      UPDATE nft_tokens
      SET image_url = COALESCE(@imageUrl, image_url), image_checked_ts = @checkedTs
      WHERE contract = @contract AND token_id = @tokenId
    `);
    this.listUriPendingStmt = db.prepare(`
      SELECT * FROM nft_tokens
      WHERE token_uri IS NULL
        AND (metadata_fetched_ts IS NULL OR metadata_fetched_ts < @staleBefore)
      ORDER BY last_ts DESC
      LIMIT @limit
    `);
    this.listUriPendingForContractStmt = db.prepare(`
      SELECT * FROM nft_tokens
      WHERE contract = @contract AND token_uri IS NULL
        AND (metadata_fetched_ts IS NULL OR metadata_fetched_ts < @staleBefore)
      ORDER BY last_ts DESC
      LIMIT @limit
    `);
    const burnList = NFT_BURN_ADDRESSES.map((a) => `'${a}'`).join(", ");
    this.holderCountStmt = db.prepare(
      `SELECT COUNT(DISTINCT owner) AS c FROM nft_tokens WHERE contract = @contract AND owner NOT IN (${burnList})`,
    );
    this.tokenCountStmt = db.prepare(`SELECT COUNT(*) AS c FROM nft_tokens WHERE contract = @contract`);
    this.transferCountStmt = db.prepare(
      `SELECT COUNT(*) AS c FROM nft_transfers WHERE contract = @contract`,
    );
    this.hasActivityStmt = db.prepare(
      `SELECT 1 AS one FROM nft_tokens WHERE contract = @contract LIMIT 1`,
    );
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM nft_transfers`);
    // Backfill source: ERC-721 Transfer logs already stored by the core indexer.
    // topic3 present = tokenId indexed = ERC-721 (an ERC-20 Transfer has 3 topics).
    this.logsInRangeStmt = db.prepare(`
      SELECT tx_hash, log_index, block_number, ts, address, topic1, topic2, topic3
      FROM logs
      WHERE topic0 = @topic0 AND topic3 IS NOT NULL
        AND block_number BETWEEN @from AND @to
    `);
    this.upsertTx = db.transaction((rows: StoredNftTransfer[]) => {
      for (const r of rows) this.insertTransferStmt.run(r);
      // Ownership is applied for every row (not just newly-inserted transfers):
      // the latest-wins guard makes replays harmless and keeps backfill-derived
      // ownership correct even when the transfer row already existed.
      for (const r of coalesceNftOwnership(rows)) this.ownerUpsertStmt.run(r);
    });

    /* ------------------------------ ERC-1155 ------------------------------ */

    this.insert1155Stmt = db.prepare(`
      INSERT OR IGNORE INTO nft_1155_transfers
        (tx_hash, log_index, transfer_index, block_number, ts, contract, token_id, from_addr, to_addr, amount)
      VALUES
        (@txHash, @logIndex, @transferIndex, @blockNumber, @ts, @contract, @tokenId, @from, @to, @amount)
    `);
    this.balance1155RawStmt = db.prepare(`
      SELECT amount FROM nft_1155_balances
      WHERE contract = @contract AND token_id = @tokenId AND owner = @owner
    `);
    // Absolute write: the new sum is computed in JS with BigInt (exact — SQLite
    // integer math tops out at 64 bits and REAL loses precision). Safe against
    // lost updates because SQLite serializes everything on one connection and
    // this runs inside the surrounding transaction. last* only move forward.
    this.balance1155UpsertStmt = db.prepare(`
      INSERT INTO nft_1155_balances
        (contract, token_id, owner, amount, last_block, last_log_index, last_ts)
      VALUES (@contract, @tokenId, @owner, @amount, @lastBlock, @lastLogIndex, @lastTs)
      ON CONFLICT(contract, token_id, owner) DO UPDATE SET
        amount = excluded.amount,
        last_block = MAX(nft_1155_balances.last_block, excluded.last_block),
        last_log_index = CASE
          WHEN excluded.last_block > nft_1155_balances.last_block
            OR (excluded.last_block = nft_1155_balances.last_block
                AND excluded.last_log_index > nft_1155_balances.last_log_index)
          THEN excluded.last_log_index ELSE nft_1155_balances.last_log_index END,
        last_ts = MAX(nft_1155_balances.last_ts, excluded.last_ts)
    `);
    // Positive holdings only (CAST keeps the SIGN exact even when the decimal
    // string exceeds REAL precision), newest-touched first, joined with the
    // per-token metadata cache so a gallery page is one query.
    this.holdings1155Stmt = db.prepare(`
      SELECT b.*, t.token_uri, t.image_url, t.metadata_fetched_ts
      FROM nft_1155_balances b
      LEFT JOIN nft_1155_tokens t ON t.contract = b.contract AND t.token_id = b.token_id
      WHERE b.owner = @owner AND CAST(b.amount AS REAL) > 0
      ORDER BY b.last_block DESC, b.last_log_index DESC
      LIMIT @limit OFFSET @offset
    `);
    this.count1155ByOwnerStmt = db.prepare(
      `SELECT COUNT(*) AS c FROM nft_1155_balances WHERE owner = @owner AND CAST(amount AS REAL) > 0`,
    );
    this.get1155BalanceStmt = db.prepare(`
      SELECT b.*, t.token_uri, t.image_url, t.metadata_fetched_ts
      FROM nft_1155_balances b
      LEFT JOIN nft_1155_tokens t ON t.contract = b.contract AND t.token_id = b.token_id
      WHERE b.contract = @contract AND b.token_id = @tokenId AND b.owner = @owner
    `);
    this.set1155MetadataStmt = db.prepare(`
      INSERT INTO nft_1155_tokens (contract, token_id, token_uri, image_url, metadata_fetched_ts)
      VALUES (@contract, @tokenId, @tokenUri, @imageUrl, @fetchedTs)
      ON CONFLICT(contract, token_id) DO UPDATE SET
        token_uri = excluded.token_uri,
        image_url = excluded.image_url,
        metadata_fetched_ts = excluded.metadata_fetched_ts
    `);
    this.holder1155CountStmt = db.prepare(
      `SELECT COUNT(DISTINCT owner) AS c FROM nft_1155_balances WHERE contract = @contract AND CAST(amount AS REAL) > 0`,
    );
    this.token1155CountStmt = db.prepare(
      `SELECT COUNT(DISTINCT token_id) AS c FROM nft_1155_balances WHERE contract = @contract`,
    );
    this.transfer1155CountStmt = db.prepare(
      `SELECT COUNT(*) AS c FROM nft_1155_transfers WHERE contract = @contract`,
    );
    this.has1155ActivityStmt = db.prepare(
      `SELECT 1 AS one FROM nft_1155_balances WHERE contract = @contract LIMIT 1`,
    );
    this.count1155Stmt = db.prepare(`SELECT COUNT(*) AS c FROM nft_1155_transfers`);
    this.count1155NegativeStmt = db.prepare(
      `SELECT COUNT(*) AS c FROM nft_1155_balances WHERE CAST(amount AS REAL) < 0`,
    );
    // Backfill source: TransferSingle/TransferBatch logs already stored by the
    // core indexer — data carries the ids/values, so it is selected too.
    this.logs1155InRangeStmt = db.prepare(`
      SELECT tx_hash, log_index, block_number, ts, address, topic0, topic1, topic2, topic3, data
      FROM logs
      WHERE topic0 IN (@single, @batch)
        AND block_number BETWEEN @from AND @to
    `);
    this.upsert1155Tx = db.transaction((rows: StoredNft1155Transfer[]): Nft1155ApplyResult => {
      // The SwapIndexer.flush pattern: INSERT OR IGNORE reports changes=0 for
      // rows the PK already holds, and ONLY the genuinely-new legs feed the
      // additive balance deltas — replaying an already-applied delta would
      // double-count the balance forever.
      const fresh: StoredNft1155Transfer[] = [];
      for (const r of rows) {
        if (this.insert1155Stmt.run(r).changes > 0) fresh.push(r);
      }
      let negativeBalances = 0;
      for (const d of aggregate1155Deltas(fresh)) {
        const cur = this.balance1155RawStmt.get({
          contract: d.contract,
          tokenId: d.tokenId,
          owner: d.owner,
        }) as { amount: string } | undefined;
        let base = 0n;
        if (cur) {
          try {
            base = BigInt(cur.amount);
          } catch {
            base = 0n;
          }
        }
        const next = base + d.delta;
        if (next < 0n) negativeBalances++;
        this.balance1155UpsertStmt.run({
          contract: d.contract,
          tokenId: d.tokenId,
          owner: d.owner,
          amount: next.toString(),
          lastBlock: d.lastBlock,
          lastLogIndex: d.lastLogIndex,
          lastTs: d.lastTs,
        });
      }
      return { inserted: fresh.length, negativeBalances };
    });
  }

  /** Insert transfers and apply the coalesced latest-wins ownership upserts. */
  public upsertTransfers(rows: StoredNftTransfer[]): void {
    if (rows.length) this.upsertTx(rows);
  }

  /**
   * A collection's transfers, newest first. The cursor is a (block, logIndex)
   * tuple: `beforeLog` 0 (the default) degrades to the legacy bare-block
   * `block_number < beforeBlock` semantics, so old callers page identically.
   */
  public transfersByContract(
    contract: string,
    limit: number,
    beforeBlock = Number.MAX_SAFE_INTEGER,
    beforeLogIndex = 0,
  ): StoredNftTransfer[] {
    return (
      this.byContractStmt.all({
        contract: contract.toLowerCase(),
        before: beforeBlock,
        beforeLog: beforeLogIndex,
        limit,
      }) as TransferRow[]
    ).map(toTransfer);
  }

  /** A wallet's tokens, newest-acquired first (paged by limit/offset). */
  public tokensByOwner(owner: string, limit: number, offset = 0): StoredNftToken[] {
    return (
      this.tokensByOwnerStmt.all({ owner: owner.toLowerCase(), limit, offset }) as TokenRow[]
    ).map(toToken);
  }

  public countByOwner(owner: string): number {
    return (this.countByOwnerStmt.get({ owner: owner.toLowerCase() }) as { c: number }).c;
  }

  /** Sqlite mirror of the Pg per-collection holdings read — rollback parity. */
  public holdingsSummaryByOwner(
    owner: string,
    limit: number,
  ): Array<{ contract: string; heldCount: number; lastTs: number }> {
    const rows = this.db
      .prepare(
        `SELECT contract, SUM(cnt) AS held, MAX(last_ts) AS last_ts FROM (
           SELECT contract, COUNT(*) AS cnt, MAX(last_ts) AS last_ts
             FROM nft_tokens WHERE owner = ? GROUP BY contract
           UNION ALL
           SELECT contract, SUM(CAST(amount AS REAL)) AS cnt, MAX(last_ts) AS last_ts
             FROM nft_1155_balances WHERE owner = ? AND CAST(amount AS REAL) > 0 GROUP BY contract
         ) GROUP BY contract ORDER BY held DESC LIMIT ?`,
      )
      .all(owner.toLowerCase(), owner.toLowerCase(), Math.max(1, Math.min(200, limit))) as Array<{
      contract: string;
      held: number;
      last_ts: number;
    }>;
    return rows.map((r) => ({ contract: r.contract, heldCount: r.held, lastTs: r.last_ts }));
  }

  public getToken(contract: string, tokenId: string): StoredNftToken | undefined {
    const row = this.getTokenStmt.get({ contract: contract.toLowerCase(), tokenId }) as
      | TokenRow
      | undefined;
    return row ? toToken(row) : undefined;
  }

  /** Cache lazily-resolved metadata (tokenURI + display image) on the token row. */
  public setMetadata(
    contract: string,
    tokenId: string,
    tokenUri: string | null,
    imageUrl: string | null,
    fetchedTs: number,
  ): void {
    this.setMetadataStmt.run({
      contract: contract.toLowerCase(),
      tokenId,
      tokenUri,
      imageUrl,
      fetchedTs,
    });
  }

  /** NftImageJob work queue (see the prepared statement for the predicate). */
  public listImagePending(nowSec: number, retrySec: number, limit: number): StoredNftToken[] {
    const rows = this.listImagePendingStmt.all({
      staleBefore: nowSec - retrySec,
      limit: Math.max(1, Math.min(200, limit)),
    }) as TokenRow[];
    return rows.map(toToken);
  }

  /** Store a fetched image (or stamp a failed attempt with imageUrl null). */
  public setImage(contract: string, tokenId: string, imageUrl: string | null, checkedTs: number): void {
    this.setImageStmt.run({ contract: contract.toLowerCase(), tokenId, imageUrl, checkedTs });
  }

  /** NftImageJob upstream: no tokenURI yet, recently-active tokens first. */
  public listUriPending(nowSec: number, retrySec: number, limit: number): StoredNftToken[] {
    const rows = this.listUriPendingStmt.all({
      staleBefore: nowSec - retrySec,
      limit: Math.max(1, Math.min(200, limit)),
    }) as TokenRow[];
    return rows.map(toToken);
  }

  /** listUriPending scoped to one collection (volume-priority path). */
  public listUriPendingForContract(
    contract: string,
    nowSec: number,
    retrySec: number,
    limit: number,
  ): StoredNftToken[] {
    const rows = this.listUriPendingForContractStmt.all({
      contract: contract.toLowerCase(),
      staleBefore: nowSec - retrySec,
      limit: Math.max(1, Math.min(200, limit)),
    }) as TokenRow[];
    return rows.map(toToken);
  }

  public collectionStats(contract: string): NftCollectionStats {
    const c = contract.toLowerCase();
    return {
      holderCount: (this.holderCountStmt.get({ contract: c }) as { c: number }).c,
      tokenCount: (this.tokenCountStmt.get({ contract: c }) as { c: number }).c,
      transferCount: (this.transferCountStmt.get({ contract: c }) as { c: number }).c,
    };
  }

  /** Whether the contract has any tracked ERC-721 tokens (tokenStandard chip). */
  public hasActivity(contract: string): boolean {
    return this.hasActivityStmt.get({ contract: contract.toLowerCase() }) !== undefined;
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }

  /* ------------------------------ ERC-1155 ------------------------------ */

  /**
   * Insert 1155 transfer legs and apply additive balance deltas for the
   * GENUINELY new ones only (the double-count guard). Returns how many legs
   * were fresh and how many touched balances ended negative — the caller
   * decides the log level (anomaly on the live path, transient mid-backfill).
   */
  public upsert1155Transfers(rows: StoredNft1155Transfer[]): Nft1155ApplyResult {
    if (!rows.length) return { inserted: 0, negativeBalances: 0 };
    return this.upsert1155Tx(rows);
  }

  /** A wallet's positive 1155 holdings, newest-touched first (limit/offset paging). */
  public holdings1155ByOwner(owner: string, limit: number, offset = 0): StoredNft1155Balance[] {
    return (
      this.holdings1155Stmt.all({ owner: owner.toLowerCase(), limit, offset }) as Balance1155Row[]
    ).map(toBalance1155);
  }

  public count1155ByOwner(owner: string): number {
    return (this.count1155ByOwnerStmt.get({ owner: owner.toLowerCase() }) as { c: number }).c;
  }

  /** One balance row (amount clamped ≥ 0 at the read boundary), or undefined. */
  public get1155Balance(
    contract: string,
    tokenId: string,
    owner: string,
  ): StoredNft1155Balance | undefined {
    const row = this.get1155BalanceStmt.get({
      contract: contract.toLowerCase(),
      tokenId,
      owner: owner.toLowerCase(),
    }) as Balance1155Row | undefined;
    return row ? toBalance1155(row) : undefined;
  }

  /** Cache lazily-resolved uri(id) metadata per (contract, tokenId). */
  public set1155Metadata(
    contract: string,
    tokenId: string,
    tokenUri: string | null,
    imageUrl: string | null,
    fetchedTs: number,
  ): void {
    this.set1155MetadataStmt.run({
      contract: contract.toLowerCase(),
      tokenId,
      tokenUri,
      imageUrl,
      fetchedTs,
    });
  }

  /**
   * 1155 collection aggregates. holderCount counts positive-balance owners
   * (burn addresses never receive balance rows); tokenCount counts token ids
   * ever tracked; transferCount counts LEGS (a batch is N legs).
   */
  public collection1155Stats(contract: string): NftCollectionStats {
    const c = contract.toLowerCase();
    return {
      holderCount: (this.holder1155CountStmt.get({ contract: c }) as { c: number }).c,
      tokenCount: (this.token1155CountStmt.get({ contract: c }) as { c: number }).c,
      transferCount: (this.transfer1155CountStmt.get({ contract: c }) as { c: number }).c,
    };
  }

  /** Whether the contract has any tracked ERC-1155 balances (tokenStandard chip). */
  public has1155Activity(contract: string): boolean {
    return this.has1155ActivityStmt.get({ contract: contract.toLowerCase() }) !== undefined;
  }

  public count1155(): number {
    return (this.count1155Stmt.get() as { c: number }).c;
  }

  /**
   * Balance rows whose raw sum is still negative — after a completed backfill
   * these are genuinely non-compliant transfer data (they are hidden from all
   * serving paths either way).
   */
  public count1155Negative(): number {
    return (this.count1155NegativeStmt.get() as { c: number }).c;
  }

  /** Stored TransferSingle/TransferBatch logs in range (backfill source — no RPC). */
  public transfer1155LogsInRange(
    singleTopic: string,
    batchTopic: string,
    fromBlock: number,
    toBlock: number,
  ): Nft1155LogRow[] {
    const rows = this.logs1155InRangeStmt.all({
      single: singleTopic,
      batch: batchTopic,
      from: fromBlock,
      to: toBlock,
    }) as Array<{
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
    }>;
    return rows.map((r) => ({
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
    }));
  }

  /** Stored 4-topic Transfer logs in [fromBlock, toBlock] (backfill source — no RPC). */
  public transferLogsInRange(topic0: string, fromBlock: number, toBlock: number): NftTransferLogRow[] {
    const rows = this.logsInRangeStmt.all({ topic0, from: fromBlock, to: toBlock }) as Array<{
      tx_hash: string;
      log_index: number;
      block_number: number;
      ts: number;
      address: string;
      topic1: string | null;
      topic2: string | null;
      topic3: string | null;
    }>;
    return rows.map((r) => ({
      txHash: r.tx_hash,
      logIndex: r.log_index,
      blockNumber: r.block_number,
      ts: r.ts,
      address: r.address,
      topic1: r.topic1,
      topic2: r.topic2,
      topic3: r.topic3,
    }));
  }
}
