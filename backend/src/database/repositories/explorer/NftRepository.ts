import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { StoredNftToken, StoredNftTransfer } from "../../../types";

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

/**
 * SQLite-backed ERC-721 store: append-only nft_transfers plus a derived
 * nft_tokens ownership table maintained latest-wins by (block, log_index).
 * Every write is idempotent (INSERT OR IGNORE / guarded upsert), so live
 * re-ingest and backfill re-runs over the same logs are safe.
 */
export class NftRepository {
  private readonly insertTransferStmt: Statement;
  private readonly ownerUpsertStmt: Statement;
  private readonly byContractStmt: Statement;
  private readonly tokensByOwnerStmt: Statement;
  private readonly countByOwnerStmt: Statement;
  private readonly getTokenStmt: Statement;
  private readonly setMetadataStmt: Statement;
  private readonly holderCountStmt: Statement;
  private readonly tokenCountStmt: Statement;
  private readonly transferCountStmt: Statement;
  private readonly hasActivityStmt: Statement;
  private readonly countStmt: Statement;
  private readonly logsInRangeStmt: Statement;
  private readonly upsertTx: (rows: StoredNftTransfer[]) => void;

  constructor(db: SqliteDatabase) {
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
    this.byContractStmt = db.prepare(`
      SELECT * FROM nft_transfers
      WHERE contract = @contract AND block_number < @before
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
  }

  /** Insert transfers and apply the coalesced latest-wins ownership upserts. */
  public upsertTransfers(rows: StoredNftTransfer[]): void {
    if (rows.length) this.upsertTx(rows);
  }

  public transfersByContract(
    contract: string,
    limit: number,
    beforeBlock = Number.MAX_SAFE_INTEGER,
  ): StoredNftTransfer[] {
    return (
      this.byContractStmt.all({
        contract: contract.toLowerCase(),
        before: beforeBlock,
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
