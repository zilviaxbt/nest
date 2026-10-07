import type {
  AddressEntity,
  AddressRelationship,
  AddressStat,
  EntityLabel,
  NftCollectionWindowStats,
  StoredBlock,
  StoredContractCreation,
  StoredLog,
  StoredNativeTransfer,
  StoredNft1155Balance,
  StoredNft1155Transfer,
  StoredNftCollection,
  StoredNftSale,
  StoredNftToken,
  StoredNftTransfer,
  StoredTokenTransfer,
  StoredTransaction,
} from "../../../types";
import type { AddressTouch } from "./AddressRepository";
import type {
  Nft1155ApplyResult,
  Nft1155LogRow,
  NftCollectionStats,
  NftTransferLogRow,
} from "./NftRepository";
import type { TxDirection, TxReceiptData } from "./TransactionRepository";
import type { HolderBalance } from "./TokenTransferRepository";
import type { BalanceDelta } from "./balanceDeltas";
import type { PartitionBound } from "../pgCatalog";
import type { LeafSpec } from "./partitionLayout";
import type {
  ExplorerHistoryTable,
  RetentionFloorsRecord,
  RetentionWriteView,
  TableNumbers,
} from "./retentionFloors";

export type { AddressTouch } from "./AddressRepository";
export type { BalanceDelta } from "./balanceDeltas";
export type { HolderBalance } from "./TokenTransferRepository";
export type {
  Nft1155ApplyResult,
  Nft1155LogRow,
  NftCollectionStats,
  NftTransferLogRow,
} from "./NftRepository";
export type { TxDirection, TxReceiptData } from "./TransactionRepository";

/**
 * Async explorer repository contracts.
 *
 * These mirror the synchronous better-sqlite3 repositories exactly, but every
 * method returns a `Promise`. This is the seam that lets the explorer's
 * normalized-chain dataset run on EITHER SQLite (via a thin async adapter over
 * the existing sync repos) or Postgres (native async `pg`), selected by
 * `EXPLORER_DB_BACKEND`. All explorer consumers (CoreIndexer, ReceiptEnricher,
 * RelationshipAggregator, ExplorerService, LabelService, metrics) depend on
 * these interfaces, never on a concrete driver.
 */
/**
 * Meta key: unix ts (seconds) the pruner last drained logs and token_transfers
 * to. Written by ExplorerPruner after it fully drains a retention pass — the
 * pruner is the one component that knows the cutoff it deleted to.
 *
 * Until Explorer Plan A PR-0 (2026-10-07) this gated ERC-20 deltas: they were
 * keyed on token_transfers PK novelty, the pruner deletes those rows, so rows
 * below the line had their deltas skipped. That also dropped the deltas of
 * every never-ingested block healed after its ts fell below the line. Deltas
 * now key on BLOCK novelty ({@link META_EXPLORER_DELTA_FLOOR_BLOCK}) and the
 * balance path no longer reads this key. It remains NftBackfiller's
 * stored-log bound (logs below it are pruned, so walking past it derives
 * nothing) and an input to the one-time delta floor seed.
 */
export const META_BALANCES_COVERED_FROM = "balances:covered_from";

/**
 * Meta key: the frozen delta floor block D. ERC-20 balance deltas are applied
 * for exactly the blocks whose `blocks` row a persist transaction newly
 * inserts, at or above D. `blocks` rows are never deleted, so "row already
 * present" proves the block's deltas were applied once, whatever the pruner
 * did to its transfer rows. Below D a novel block applies no delta, which is
 * what the old covered_from gate did for those blocks.
 *
 * Seeded once (CoreIndexer's deltaFloor.ensureDeltaFloor, at explorer boot)
 * and never moved: 0 on a store the pruner never touched, otherwise at least
 * 50,000,000 (above every range the deleted fill-explorer-gap.mjs applied
 * deltas for without inserting blocks rows) and at most the lowest block still
 * owed, so a late heal keeps its deltas whenever it lands.
 */
export const META_EXPLORER_DELTA_FLOOR_BLOCK = "explorer:delta_floor_block";

/** Aggregated per-block counters over a trailing time window (overview "24h" stats). */
export interface BlockWindowCounts {
  /** Blocks whose ts falls in the window. 0 means "no data", not "zero activity". */
  blocks: number;
  txCount: number;
  tokenTransferCount: number;
}

export interface IBlockRepository {
  upsert(block: StoredBlock): Promise<void>;
  /**
   * Upsert blocks and return the numbers that were genuinely NEW (no prior row).
   * This is the freshness gate the additive side effects key off: a block's
   * address_stats counters and ERC-20 balance deltas are applied in the same
   * transaction that first inserts its blocks row, and blocks are never
   * pruned, so "row already present" is a durable "already counted" signal.
   * Existing rows are still refreshed — receipt-fidelity fields arrive on
   * re-ingest — they just don't report as new.
   */
  upsertMany(blocks: StoredBlock[]): Promise<number[]>;
  getByNumber(number: number): Promise<StoredBlock | undefined>;
  getByHash(hash: string): Promise<StoredBlock | undefined>;
  latest(limit: number, beforeNumber?: number): Promise<StoredBlock[]>;
  count(): Promise<number>;
  maxNumber(): Promise<number | null>;
  /** Lowest indexed block number, or null when the table is empty. */
  minNumber(): Promise<number | null>;
  /**
   * Lowest block number with ts >= since, or null when none. The ts→block
   * conversion for time-based watermarks ({@link META_BALANCES_COVERED_FROM});
   * one idx_blocks_ts seek — blocks are never pruned, so it stays answerable
   * even when the history tables below the cutoff are gone.
   */
  minNumberSince(since: number): Promise<number | null>;
  /**
   * Highest block number with ts < before, or null when none: the retention
   * floor of a cutoff is this + 1 (ExplorerPruner). The highest, not the
   * first at or after the cutoff, so that an unhealed gap just above the
   * cutoff stays at or above the floor. One idx_blocks_ts seek plus a sort of
   * the one timestamp group it lands in.
   */
  maxNumberBefore(before: number): Promise<number | null>;
  /**
   * ts of the highest indexed block at or below `number`, or null when none:
   * the chain time ExplorerPruner checks the wall clock against before it
   * moves a retention floor. One primary-key seek.
   */
  tsAtOrBelow(number: number): Promise<number | null>;
  /** Count of blocks with number in the inclusive range [from, to]. */
  countInRange(from: number, to: number): Promise<number>;
  /**
   * Sums of per-block tx/token-transfer counters for blocks with ts >= since —
   * one indexed range aggregate (idx_blocks_ts). This is how the overview gets
   * true 24h totals: on this sub-second chain a latest-N window covers well under
   * a minute of chain time, so summing it undercounts a day by orders of magnitude.
   */
  countsSince(since: number): Promise<BlockWindowCounts>;
}

export interface ITransactionRepository {
  upsert(tx: StoredTransaction): Promise<void>;
  /**
   * Store transactions by hash. A hash already stored has its re-ingested
   * fields overwritten and its receipt fields (status, gas used, effective gas
   * price, fee) kept when the new value is null; the rest of the row stays.
   * Postgres does it as insert-if-absent then a conditional update of only the
   * conflicted rows that would change, valid on a plain or a partitioned table.
   */
  upsertMany(txs: StoredTransaction[]): Promise<void>;
  // User-facing reads below (get, latest, byBlock, byAddress, count,
  // countForAddress) show no row below the transactions retention floor on
  // Postgres (Explorer Plan A PR-2, retentionFloors.ts): exactly the rows
  // today's pruner leaves, on a plain or a partitioned table. Internal
  // readers (blocksMissingReceipts, the relationship and NFT range reads) are
  // not floored: what they can still use is strictly more complete.
  /**
   * The stored transaction with this hash. Should a deep reorg have left a
   * copy in two partitions, the one at the higher block (what the old
   * single-row upsert would have kept).
   */
  get(hash: string): Promise<StoredTransaction | undefined>;
  /**
   * Newest-first transactions with a composite (block, txIndex) tuple cursor:
   * rows strictly before (beforeBlock, beforeTxIndex); no beforeBlock is the
   * first page. beforeTxIndex 0 (the default) reproduces the legacy bare-block
   * cursor, so both stay supported. On Postgres the cursor also bounds
   * block_number <= beforeBlock, which it implies, because a row comparison
   * does not prune partitions; the floor applies as to every read here.
   */
  latest(limit: number, beforeBlock?: number, beforeTxIndex?: number): Promise<StoredTransaction[]>;
  byBlock(blockNumber: number, limit?: number): Promise<StoredTransaction[]>;
  /**
   * An address's transactions as sender, recipient or either ("all", one row
   * for a self-transfer), newest first, with {@link latest}'s cursor and
   * Postgres bounds.
   */
  byAddress(
    address: string,
    direction: TxDirection,
    limit: number,
    beforeBlock?: number,
    beforeTxIndex?: number,
  ): Promise<StoredTransaction[]>;
  /** Estimated; on a partitioned table each partition is scaled to its part above the floor. */
  count(): Promise<number>;
  countForAddress(address: string): Promise<number>;
  /** Pending-receipt backlog; an estimate on Postgres, never an exact count of a partitioned table. */
  countMissingReceipts(): Promise<number>;
  blocksMissingReceipts(limit: number): Promise<number[]>;
  /**
   * Backfill receipt fields. Postgres updates per block, matching each row on
   * `rows[i].blockNumber` as well as its hash, so a partitioned table is
   * touched one partition at a time; the SQLite twin matches on hash alone.
   * Postgres first locks all of the rows in the order upsertMany locks
   * re-ingested rows in (partition by name, then hash; hash order on a plain
   * table), so the two writers queue on shared rows instead of deadlocking.
   */
  setReceiptData(rows: TxReceiptData[]): Promise<void>;
  /**
   * Delete up to `limit` transactions older than `cutoffTs` in one bounded
   * transaction (same backlog-draining contract as swaps.pruneOlderThanChunk;
   * the ExplorerPruner's chunked-drain unit, served by idx_tx_ts).
   *
   * On Postgres every table's chunk (this one and its three siblings) reads
   * the table's relkind first and deletes from a plain table only, through
   * `DELETE FROM ONLY`. A table partitioned by Explorer Plan A is retired a
   * whole partition at a time instead, so its chunk deletes nothing and
   * returns 0, which ExplorerPruner's drain reads as drained.
   */
  pruneOlderThanChunk(cutoffTs: number, limit: number): Promise<number>;
}

export interface ILogRepository {
  /**
   * Insert logs, skipping a row whose key is already stored: (tx_hash,
   * log_index) on the plain table; on Postgres once Explorer Plan A has
   * partitioned it, the key of the partition the row lands in.
   */
  insertMany(logs: StoredLog[]): Promise<void>;
  /**
   * A transaction's logs. `blockNumber` is the block of the transaction row
   * (a transaction's logs share its block) and is required, so the lookup
   * reaches one partition once the table is partitioned on block_number. On
   * Postgres: [] when the block is below the logs retention floor, else
   * `block_number = blockNumber AND tx_hash = hash`. SQLite ignores the hint.
   */
  byTx(hash: string, blockNumber: number): Promise<StoredLog[]>;
  // NOTE: there is deliberately no byAddress here. It existed with zero
  // callers, and its index (idx_logs_address_block, 12 GB) cost write
  // amplification on the hottest insert path in the system for nothing.
  // Address-scoped history is served from transactions / token_transfers /
  // native_transfers, which all have their own byAddress. If a real need for
  // logs-by-address appears, the index has to come back with it.
  /**
   * Delete up to `limit` logs older than `cutoffTs` in one bounded transaction
   * (the ExplorerPruner's chunked-drain unit, served by idx_logs_ts — a
   * single-BIGINT index cheap enough to justify on this hottest insert path).
   * On Postgres, a partitioned table deletes nothing (see ITransactionRepository).
   */
  pruneOlderThanChunk(cutoffTs: number, limit: number): Promise<number>;
}

export interface FirstInboundTransfer {
  address: string;
  ts: number;
  blockNumber: number;
}

export interface ITokenTransferRepository {
  /**
   * Insert transfer rows; a row whose (tx_hash, log_index) is already stored
   * is skipped (on Postgres once Explorer Plan A has partitioned the table,
   * the key of the partition the row lands in). Never touches
   * token_balances: which transfers feed balances is CoreIndexer's decision
   * (block novelty at or above the delta floor), applied through
   * {@link applyBalanceDeltas} in the same transaction.
   */
  insertMany(transfers: StoredTokenTransfer[]): Promise<void>;
  /**
   * Add `deltas` to token_balances. Entries sharing a (token, address) key
   * are merged and the batch is upserted in key order (the deadlock guard
   * every balance writer shares). Purely additive: calling it twice applies
   * twice, so exactly-once is the caller's job.
   */
  applyBalanceDeltas(deltas: readonly BalanceDelta[]): Promise<void>;
  /**
   * Store `block` as {@link META_EXPLORER_DELTA_FLOOR_BLOCK} unless a floor
   * is already stored, and return the stored floor: the first writer wins and
   * the floor never moves. `seeded` is true when this call wrote it.
   */
  seedDeltaFloor(block: number): Promise<{ block: number; seeded: boolean }>;
  /**
   * Recompute token_balances from the stored transfer rows (DELETE, then one
   * aggregate INSERT). Only valid while token_transfers holds every transfer
   * ever applied: with retention pruning, or once deltas follow block novelty,
   * it would replace real balances with the sum of whatever rows survive.
   * Application.initExplorerStore refuses it on Postgres in exactly those
   * states (deltaFloor.balanceReseedRefusal).
   */
  backfillBalances(): Promise<number>;
  // User-facing reads (byTx, byToken, byAddress, countByToken, count,
  // firstInboundByToken) show no row below the token_transfers retention
  // floor on Postgres (see ITransactionRepository); byBlockRange and
  // firstBlockInRange are internal and unfloored.
  /** A transaction's transfers; `blockNumber` as {@link ILogRepository.byTx}. */
  byTx(hash: string, blockNumber: number): Promise<StoredTokenTransfer[]>;
  /**
   * Newest-first transfers with a composite (block, logIndex) tuple cursor:
   * rows strictly before (beforeBlock, beforeLogIndex). beforeLogIndex 0 (the
   * default) reproduces the legacy bare-block cursor, so both stay supported.
   * On Postgres the cursor also bounds block_number <= beforeBlock, which it
   * implies, because a row comparison does not prune partitions.
   */
  byToken(
    token: string,
    limit: number,
    beforeBlock?: number,
    beforeLogIndex?: number,
  ): Promise<StoredTokenTransfer[]>;
  /**
   * An address's transfers on either side (one row for a self-transfer),
   * newest first, with {@link byToken}'s cursor and Postgres bounds.
   */
  byAddress(address: string, limit: number, beforeBlock?: number, beforeLogIndex?: number): Promise<StoredTokenTransfer[]>;
  /**
   * All transfers with block_number in the inclusive [fromBlock, toBlock]
   * window, ordered block ASC, log_index ASC (the alerts evaluator's stream
   * tail — bounded by ALERTS_BATCH_BLOCKS, served by idx_tt_block).
   */
  byBlockRange(fromBlock: number, toBlock: number): Promise<StoredTokenTransfer[]>;
  /**
   * Lowest block_number in the inclusive [fromBlock, toBlock] window that
   * holds a transfer row, or null: one ordered idx_tt_block seek, whatever
   * the window's size. The delta floor seed walks owed ranges with it.
   */
  firstBlockInRange(fromBlock: number, toBlock: number): Promise<number | null>;
  countByToken(token: string): Promise<number>;
  count(): Promise<number>;
  topHolders(token: string, limit: number): Promise<HolderBalance[]>;
  holderCount(token: string): Promise<number>;
  /** Positive ERC-20 balances held by a wallet (materialized token_balances lookup). */
  walletTokens(address: string, limit: number): Promise<HolderBalance[]>;
  /** Earliest inbound transfer of `token` per recipient (for bundling analysis). */
  firstInboundByToken(token: string, limit: number): Promise<FirstInboundTransfer[]>;
  /**
   * Delete up to `limit` transfers older than `cutoffTs` in one bounded
   * transaction (the ExplorerPruner's chunked-drain unit, served by idx_tt_ts).
   * Deliberately leaves token_balances alone: balances are maintained
   * incrementally at insert time, so dropping transfer HISTORY never moves them.
   * On Postgres, a partitioned table deletes nothing (see ITransactionRepository).
   */
  pruneOlderThanChunk(cutoffTs: number, limit: number): Promise<number>;
}

/**
 * NFT store. ERC-721: append-only nft_transfers + derived nft_tokens ownership,
 * maintained latest-wins by (block, logIndex). ERC-1155: append-only
 * nft_1155_transfers + ADDITIVE nft_1155_balances, where only genuinely-new
 * transfer legs apply deltas (replays would double-count). All writes are
 * idempotent, so live re-ingest and backfill re-runs over the same logs are safe.
 */
export interface INftRepository {
  /** Insert transfers and apply coalesced latest-wins ownership upserts. */
  upsertTransfers(rows: StoredNftTransfer[]): Promise<void>;
  /**
   * Newest-first transfers with a composite (block, logIndex) tuple cursor:
   * rows strictly before (beforeBlock, beforeLogIndex). beforeLogIndex 0 (the
   * default) reproduces the legacy bare-block cursor, so both stay supported.
   */
  transfersByContract(
    contract: string,
    limit: number,
    beforeBlock?: number,
    beforeLogIndex?: number,
  ): Promise<StoredNftTransfer[]>;
  /** A wallet's tokens, newest-acquired first (paged by limit/offset). */
  tokensByOwner(owner: string, limit: number, offset?: number): Promise<StoredNftToken[]>;
  countByOwner(owner: string): Promise<number>;
  /**
   * Per-collection held counts for one wallet, biggest holding first — 721
   * ownership rows counted plus positive 1155 balances summed, dual-standard
   * contracts merged into one row. ONE grouped read (both owner indexes), so
   * the Nestfolio Collections Held table + treemap never page a gallery.
   */
  holdingsSummaryByOwner(
    owner: string,
    limit: number,
  ): Promise<Array<{ contract: string; heldCount: number; lastTs: number }>>;
  getToken(contract: string, tokenId: string): Promise<StoredNftToken | undefined>;
  /** Cache lazily-resolved metadata (tokenURI + display image) on the token row. */
  setMetadata(
    contract: string,
    tokenId: string,
    tokenUri: string | null,
    imageUrl: string | null,
    fetchedTs: number,
  ): Promise<void>;
  /** NftImageJob queue: uri'd, imageless, attempt older than the retry window. */
  listImagePending(nowSec: number, retrySec: number, limit: number): Promise<StoredNftToken[]>;
  /**
   * NftImageJob upstream: tokens with NO tokenURI yet (page views resolve
   * these lazily, which leaves everything nobody viewed unresolved forever) —
   * recently-active first.
   */
  listUriPending(nowSec: number, retrySec: number, limit: number): Promise<StoredNftToken[]>;
  /**
   * listUriPending scoped to ONE collection — the volume-priority path
   * (owner ruling 2026-08-25: high-volume collections' images fill first).
   */
  listUriPendingForContract(
    contract: string,
    nowSec: number,
    retrySec: number,
    limit: number,
  ): Promise<StoredNftToken[]>;
  /** Store a fetched image (null = stamp a failed attempt only). */
  setImage(contract: string, tokenId: string, imageUrl: string | null, checkedTs: number): Promise<void>;
  /** Holder/token/transfer counts (holders exclude burn addresses). */
  collectionStats(contract: string): Promise<NftCollectionStats>;
  /** Whether the contract has any tracked ERC-721 tokens (tokenStandard chip). */
  hasActivity(contract: string): Promise<boolean>;
  count(): Promise<number>;
  /** Stored 4-topic Transfer logs in [fromBlock, toBlock] (backfill source — no RPC). */
  transferLogsInRange(
    topic0: string,
    fromBlock: number,
    toBlock: number,
  ): Promise<NftTransferLogRow[]>;
  /**
   * Insert 1155 transfer legs; balance deltas apply ONLY to genuinely-new legs
   * (the double-count guard). Reports fresh-leg and negative-balance counts so
   * the caller picks the log level.
   */
  upsert1155Transfers(rows: StoredNft1155Transfer[]): Promise<Nft1155ApplyResult>;
  /** A wallet's positive 1155 holdings, newest-touched first (limit/offset). */
  holdings1155ByOwner(owner: string, limit: number, offset?: number): Promise<StoredNft1155Balance[]>;
  count1155ByOwner(owner: string): Promise<number>;
  /** One balance row (amount clamped ≥ 0 at the read boundary), or undefined. */
  get1155Balance(
    contract: string,
    tokenId: string,
    owner: string,
  ): Promise<StoredNft1155Balance | undefined>;
  /** Cache lazily-resolved uri(id) metadata per (contract, tokenId). */
  set1155Metadata(
    contract: string,
    tokenId: string,
    tokenUri: string | null,
    imageUrl: string | null,
    fetchedTs: number,
  ): Promise<void>;
  /** 1155 collection aggregates (positive-balance holders; transferCount is legs). */
  collection1155Stats(contract: string): Promise<NftCollectionStats>;
  /** Whether the contract has any tracked ERC-1155 balances (tokenStandard chip). */
  has1155Activity(contract: string): Promise<boolean>;
  count1155(): Promise<number>;
  /** Balance rows whose raw additive sum is negative (bad data diagnostics). */
  count1155Negative(): Promise<number>;
  /** Stored TransferSingle/TransferBatch logs in range (backfill source — no RPC). */
  transfer1155LogsInRange(
    singleTopic: string,
    batchTopic: string,
    fromBlock: number,
    toBlock: number,
  ): Promise<Nft1155LogRow[]>;
}

/* ------------------------------- NFT market ------------------------------- */

/** Aggregates over nft_sales for one (contract, window). kind='sale' figures
 * and kind='amm_swap' figures are computed separately — never blended. */
export interface NftSaleAggregates {
  saleCount: number;
  volumeNative: number;
  uniqueBuyers: number;
  uniqueSellers: number;
  /** Median of priced kind='sale' rows (percentile_cont on PG, manual on SQLite). */
  medianNative: number | null;
  ammCount: number;
  ammVolumeNative: number;
}

export interface NftHolderDistribution {
  holders: number;
  /** Share (0..1) of tracked supply held by the top 10 holders; null when empty. */
  top10Share: number | null;
}

export interface NftVenueCount {
  venue: string;
  count: number;
}

/** Leaderboard sort keys (whitelist — mapped to columns, never interpolated raw). */
export type NftLeaderboardSort =
  | "sale_count"
  | "unique_buyers"
  | "volume_native"
  | "median_native"
  | "floor_native"
  | "wash_score";

export interface NftLeaderboardRow {
  stats: NftCollectionWindowStats;
  collection: StoredNftCollection;
}

/** Tape cursor: strictly-before position in (block, logIndex, fillIndex) DESC order. */
export interface NftSaleCursor {
  block: number;
  logIndex: number;
  fillIndex: number;
}

/**
 * NFT market store (Stage A): the normalized sales tape plus the per-collection
 * stats/collection registry the NftStatsJob maintains and the market API reads.
 * Every write is idempotent (PK-gated ON CONFLICT DO NOTHING inserts, full-row
 * upserts for the derived tables), so the normalizer's chunk replays and stats
 * recomputes are always safe.
 */
export interface INftMarketRepository {
  /** Insert sales (ON CONFLICT DO NOTHING); returns how many were genuinely new. */
  insertSales(rows: StoredNftSale[]): Promise<number>;
  /** Stored logs whose topic0 is in `topics`, in [from, to], block/log ASC (no RPC). */
  logsByTopicsInRange(topics: string[], fromBlock: number, toBlock: number): Promise<StoredLog[]>;
  /** ERC-721 transfers in the inclusive block range (fallback-matcher source). */
  nftTransfersInRange(fromBlock: number, toBlock: number): Promise<StoredNftTransfer[]>;
  /** ERC-1155 transfer legs in the inclusive block range (fallback-matcher source). */
  nft1155TransfersInRange(fromBlock: number, toBlock: number): Promise<StoredNft1155Transfer[]>;
  /**
   * Transactions by hash (chunked IN — the fallback matcher's value/mediator
   * read), among those in the inclusive [fromBlock, toBlock]. The range is
   * required: every hash the normalizer asks for comes from an NFT transfer of
   * the chunk it is processing, so its transaction is in that chunk's blocks,
   * and the bound lets the lookup reach only the partitions holding them.
   * SQLite ignores it. Not retention-floored (internal).
   */
  transactionsByHashes(hashes: string[], fromBlock: number, toBlock: number): Promise<StoredTransaction[]>;
  /** `token` (e.g. WETH) transfer legs within the given txs (payment detection); range as transactionsByHashes. */
  tokenTransfersByTxHashes(
    hashes: string[],
    token: string,
    fromBlock: number,
    toBlock: number,
  ): Promise<StoredTokenTransfer[]>;
  /**
   * Which of `addrs` are known contracts (address_stats.is_contract or a
   * contract_creations row). Absence proves nothing — callers treat unknown
   * addresses as EOAs, the honest default on a partially-indexed store.
   */
  knownContracts(addrs: string[]): Promise<Set<string>>;
  /** Distinct sale contracts with any nft_sales row since `since` (hot set). */
  contractsWithSalesSince(since: number): Promise<string[]>;
  /**
   * Every distinct contract ever seen in nft_sales, STALEST FIRST: contracts
   * with no nft_collections row lead, then ascending updated_ts. A full
   * distinct scan of the tape — the stats job reads it on its hours-long
   * catalog cadence for the cold rotation, never per tick.
   */
  saleContractsByStaleness(): Promise<string[]>;
  /**
   * Registry contracts only, oldest updated_ts first: the cheap boot list for
   * the cold rotation (nft_collections is ~19k rows; no tape read).
   */
  collectionsByStaleness(): Promise<string[]>;
  /** Highest block_number in nft_sales, or null on an empty tape. */
  maxSaleBlock(): Promise<number | null>;
  /**
   * Contracts with an nft_sales row ABOVE `block` (block_number index range),
   * split by what moved: `trade` contracts gained a 'sale'/'amm_swap' row
   * (window stats changed), `mintOnly` contracts gained only mints (just the
   * registry row and holders changed). `maxBlock` is the highest block seen.
   * Keyed on block, not ts, so rows a lagging normalizer lands late (old ts,
   * new block) are still caught.
   */
  contractsWithSalesAboveBlock(
    block: number,
  ): Promise<{ trade: string[]; mintOnly: string[]; maxBlock: number | null }>;
  /**
   * Distinct contracts with a TRADE row (kind <> 'mint') whose ts is in
   * [fromTs, toTs): the window-edge crossings. Mints never enter a window
   * figure, so their crossings change nothing.
   */
  contractsWithTradesInTsRange(fromTs: number, toTs: number): Promise<string[]>;
  saleAggregates(contract: string, since: number): Promise<NftSaleAggregates>;
  /**
   * kind='sale' rows since `since`, oldest first, capped at `limit` (wash
   * input). Ordered (ts, block, log, fill): identical to block order because
   * block timestamps never decrease, and it lets (contract, ts) serve the scan.
   */
  salesByContractSince(contract: string, since: number, limit: number): Promise<StoredNftSale[]>;
  /**
   * Tape: newest-first sales page, strictly before the cursor when given.
   * Ordered (ts, block, log, fill) DESC for the same index reason as above.
   */
  salesByContract(contract: string, limit: number, cursor?: NftSaleCursor): Promise<StoredNftSale[]>;
  lifetimeSaleCount(contract: string): Promise<number>;
  /** Lowest active listing price in native, or null (floor_source='listing'). */
  lowestListingNative(contract: string): Promise<number | null>;
  /** Lowest priced sale in the window, or null (floor_source='last_sale'). */
  lowestSaleNativeSince(contract: string, since: number): Promise<number | null>;
  /** Holder count + top-10 concentration from nft_tokens / nft_1155_balances. */
  holderDistribution(contract: string): Promise<NftHolderDistribution>;
  upsertCollectionStats(rows: NftCollectionWindowStats[]): Promise<void>;
  upsertCollection(row: StoredNftCollection): Promise<void>;
  getCollection(contract: string): Promise<StoredNftCollection | undefined>;
  /** Contracts whose nft_collections row still lacks a name (meta resolution queue). */
  collectionsMissingMeta(limit: number): Promise<string[]>;
  /** Distinct venues seen in a collection's sales, with sale counts. */
  venuesSeen(contract: string): Promise<NftVenueCount[]>;
  /**
   * Chain-wide sale coverage: kind='sale' rows total and how many carry a
   * NAMED venue. One aggregate scan — callers cache it (NftStatsJob writes it
   * to meta on its catalog refresh; nothing reads it per page view).
   */
  globalSaleCoverage(): Promise<{ total: number; attributed: number }>;
  /** First sane token image becomes the collection cover; never overwrites. */
  setCollectionCoverIfEmpty(contract: string, url: string): Promise<void>;
  /** Display images for a page of tokens in one read, keyed by tokenId. */
  imagesFor(contract: string, tokenIds: string[]): Promise<Map<string, string>>;

  /**
   * Sales in the inclusive [fromBlock, toBlock] window — the alerts
   * evaluator's NFT event stream (kind='sale' only, chain order).
   */
  salesInBlockRange(
    fromBlock: number,
    toBlock: number,
  ): Promise<
    Array<{
      contract: string;
      tokenId: string;
      priceNative: number | null;
      buyer: string;
      seller: string;
      txHash: string;
      logIndex: number;
      blockNumber: number;
      ts: number;
    }>
  >;

  /**
   * One token's detail for the collection page's popup: the stored row plus
   * its full sale history (newest first, idx_nft_sales_token_ts). Null when
   * the token was never indexed.
   */
  tokenDetail(
    contract: string,
    tokenId: string,
    salesLimit: number,
  ): Promise<{
    tokenId: string;
    imageUrl: string | null;
    owner: string | null;
    sales: Array<{
      txHash: string;
      ts: number;
      priceNative: number | null;
      buyer: string;
      seller: string;
      venue: string;
    }>;
  } | null>;

  /**
   * The 24h floor per collection (nft_collection_stats, window 86400) for the
   * alerts snapshot pass — one batched read, keyed by lowercased contract;
   * missing/NULL floors map to null (a rule keeps its prior state).
   */
  floorsFor(contracts: string[]): Promise<Map<string, number | null>>;

  /**
   * floorsFor with the floor's provenance riding along — the Nestfolio
   * Collections Held table shows the same source glyph as the /nft
   * leaderboard, so an "est." value is never presented as a live floor.
   * (Separate from floorsFor: the alerts SnapshotWatcher duck-types that
   * exact Map<string, number|null> shape.)
   */
  floorDetailsFor(
    contracts: string[],
  ): Promise<Map<string, { floorNative: number | null; floorSource: "listing" | "last_sale" | null }>>;

  /**
   * The newest sales across EVERY collection — the /nft page's live feed.
   * One joined read: collection name and token image ride along, so the
   * widget never fans out into per-row lookups.
   */
  recentSalesAcrossCollections(limit: number): Promise<
    Array<{
      txHash: string;
      ts: number;
      contract: string;
      collectionName: string | null;
      tokenId: string;
      priceNative: number | null;
      buyer: string;
      image: string | null;
    }>
  >;

  /**
   * A collection's tokens for the gallery, id-ordered (numeric-aware via
   * length-then-value on the TEXT ids), offset-paged with the total so the
   * UI can page honestly. Each row carries its latest sale price when one
   * exists (idx_nft_sales_token_ts makes the correlated read cheap).
   */
  tokensPage(
    contract: string,
    limit: number,
    offset: number,
  ): Promise<{
    items: Array<{ tokenId: string; imageUrl: string | null; owner: string; lastPriceNative: number | null }>;
    total: number;
  }>;

  /**
   * The collection's tokens ranked by their highest sale ever — the closest
   * honest stand-in for rarity until trait metadata is ingested (2026-08-26:
   * nft_tokens.metadata is empty everywhere, so trait-frequency rarity cannot
   * be computed yet).
   */
  topSaleTokens(
    contract: string,
    limit: number,
  ): Promise<Array<{ tokenId: string; topPriceNative: number; saleCount: number; lastTs: number }>>;
  /** All stored windows for one contract (detail endpoint). */
  statsForContract(contract: string): Promise<NftCollectionWindowStats[]>;
  /**
   * Stats+collection join for one window, sorted by `sort` DESC (nulls last),
   * filtered to collections with lifetime_sales >= minLifetimeSales.
   */
  leaderboard(
    windowSec: number,
    sort: NftLeaderboardSort,
    limit: number,
    minLifetimeSales: number,
  ): Promise<NftLeaderboardRow[]>;
  saleCount(): Promise<number>;
}

export interface INativeTransferRepository {
  /**
   * Insert transfers, skipping a row whose key is already stored: tx_hash on
   * the plain table; on Postgres once Explorer Plan A has partitioned it, the
   * key of the partition the row lands in.
   */
  insertMany(rows: StoredNativeTransfer[]): Promise<void>;
  /** Estimated, floor-scaled once partitioned (see ITransactionRepository.count). */
  count(): Promise<number>;
  /**
   * A transaction's native transfer; `blockNumber` as
   * {@link ILogRepository.byTx}, with the native_transfers retention floor.
   */
  byTx(hash: string, blockNumber: number): Promise<StoredNativeTransfer | undefined>;
  // No byAddress: it had no caller (the address pages read transactions and
  // token_transfers), and its idx_nt_from_block / idx_nt_to_block are dead
  // weight on every insert (docs/runbooks/dead-indexes-2026-09-30.md).
  /**
   * All transfers with block_number in the inclusive [fromBlock, toBlock]
   * window, ordered block ASC (the alerts evaluator's stream tail — bounded by
   * ALERTS_BATCH_BLOCKS, served by idx_nt_block).
   */
  byBlockRange(fromBlock: number, toBlock: number): Promise<StoredNativeTransfer[]>;
  /**
   * Delete up to `limit` transfers older than `cutoffTs` in one bounded
   * transaction (the ExplorerPruner's chunked-drain unit, served by idx_nt_ts).
   * On Postgres, a partitioned table deletes nothing (see ITransactionRepository).
   */
  pruneOlderThanChunk(cutoffTs: number, limit: number): Promise<number>;
}

export interface IContractCreationRepository {
  count(): Promise<number>;
  unresolved(limit: number): Promise<StoredContractCreation[]>;
  setResolved(
    address: string,
    bytecodeHash: string,
    isProxy: number,
    implementation: string | null,
  ): Promise<void>;
  upsert(cc: StoredContractCreation): Promise<void>;
  upsertMany(rows: StoredContractCreation[]): Promise<void>;
  get(address: string): Promise<StoredContractCreation | undefined>;
  byCreator(creator: string, limit: number): Promise<StoredContractCreation[]>;
}

/** Raw per-(src,dst) transaction aggregate over a block range (relationship build). */
export interface RelTxAgg {
  src: string;
  dst: string;
  tx: number;
  success: number;
  fail: number;
  nativeVal: number | null;
  calls: number;
  firstTs: number;
  lastTs: number;
}

/** Raw per-(src,dst) token-transfer aggregate over a block range. */
export interface RelTransferAgg {
  src: string;
  dst: string;
  tt: number;
  firstTs: number;
  lastTs: number;
}

export interface IRelationshipRepository {
  applyDeltas(deltas: AddressRelationship[]): Promise<void>;
  outbound(address: string, limit: number): Promise<AddressRelationship[]>;
  inbound(address: string, limit: number): Promise<AddressRelationship[]>;
  countCounterparties(address: string): Promise<number>;
  count(): Promise<number>;
  /** First block >= `from` that has any transaction, or null (gap-skipping). */
  nextDataBlock(from: number): Promise<number | null>;
  /** Per-(from,to) tx aggregates over [from,to] (to_addr NOT NULL). */
  aggregateTxRange(from: number, to: number): Promise<RelTxAgg[]>;
  /** Per-(from,to) token-transfer aggregates over [from,to] (from != to). */
  aggregateTransferRange(from: number, to: number): Promise<RelTransferAgg[]>;
}

export interface IAddressRepository {
  touchMany(touches: AddressTouch[]): Promise<void>;
  get(address: string): Promise<AddressStat | undefined>;
  upsertEntity(entity: AddressEntity): Promise<void>;
  getEntity(address: string): Promise<AddressEntity | undefined>;
}

export interface ILabelRepository {
  upsert(label: EntityLabel): Promise<void>;
  forAddress(address: string): Promise<EntityLabel[]>;
  forAddresses(addresses: string[]): Promise<Map<string, EntityLabel[]>>;
}

/**
 * Explorer-local key/value watermarks (explorer:last_block, explorer:rel_block,
 * receipt-enricher cursor, backfill-done flags). On the SQLite backend this maps
 * onto the shared `meta` table (preserving existing watermarks); on Postgres it
 * is the explorer DB's own `meta` table (empty on first cutover, so the indexer
 * cold-starts from the head — the intended behavior).
 */
export interface IExplorerMeta {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  getNumber(key: string): Promise<number | undefined>;
  setNumber(key: string, value: number): Promise<void>;
}

/** The full async explorer repository set + a batched-write transaction seam. */
/**
 * Block ranges the explorer's live tail skipped (CoreIndexer's fast-forward
 * safety valve) and still owes. The DEX side has had this since its own
 * skip-ahead shipped; the explorer gained it 2026-08-26 after a 20,109-block
 * fast-forward left a silent hole (owner ruling: never have gaps). Postgres
 * only — the SQLite adapter no-ops, and its rollback path never fast-forwards
 * far enough to matter.
 */
export interface IExplorerGapRepository {
  /** Record a skipped range (idempotent on (from_block, to_block)). */
  record(fromBlock: number, toBlock: number, createdTs: number): Promise<void>;
  /** All owed ranges, lowest first. */
  list(): Promise<Array<{ fromBlock: number; toBlock: number; createdTs: number }>>;
  /** Raise a range's lower bound after a healed chunk (re-keys the row). */
  advance(fromBlock: number, toBlock: number, newFromBlock: number): Promise<void>;
  /** Drop a fully healed range. */
  remove(fromBlock: number, toBlock: number): Promise<void>;
  /** Owed ranges, the total blocks they cover and their span — ops surface. */
  summary(): Promise<ExplorerGapSummary>;
  /**
   * Set a block the node cannot serve aside (explorer_blocked_blocks). Repeats
   * bump `attempts` and the last-failed time; the row stays owed until
   * markHealed.
   */
  recordBlocked(blockNumber: number, reason: string, failedTs: number): Promise<void>;
  /** Blocked blocks not yet healed, least recently tried first. */
  listBlocked(limit: number): Promise<BlockedBlock[]>;
  /**
   * Mark a block healed — by the node on a retry, or by the fallback RPC —
   * keeping its row as the audit trail of where its explorer rows came from.
   * Inserts the row when the fallback healed a block before it was ever set
   * aside (during a block-by-block walk); `reason` is the node's failure.
   */
  markHealed(blockNumber: number, via: "node" | "fallback", reason: string, healedTs: number): Promise<void>;
  /** Unhealed blocked blocks and their span, plus fallback use — ops surface. */
  blockedSummary(): Promise<BlockedBlockSummary>;
}

/** A block the healer set aside because the node could not serve it. */
export interface BlockedBlock {
  blockNumber: number;
  /** The last failure, node and (when configured) fallback, capped at 500 chars. */
  reason: string;
  attempts: number;
  firstFailedTs: number;
  lastFailedTs: number;
}

export interface BlockedBlockSummary {
  /** Blocked blocks not yet healed, and their span. */
  blocks: number;
  oldest: number | null;
  newest: number | null;
  /** Blocks the fallback RPC has filled, ever (rows healed via it). */
  fallbackHealed: number;
  /** When the fallback last filled one (unix ms), or null. */
  lastFallbackHealTs: number | null;
}

export interface ExplorerGapSummary {
  ranges: number;
  blocks: number;
  /** Lowest owed block, or null when nothing is owed. */
  oldestFrom: number | null;
  /** Highest owed block, or null when nothing is owed. */
  newestTo: number | null;
}

/** The stored retention state the publisher and the boot reconciliation start from. */
export interface RetentionState {
  /** `explorer:retention_floors`, or undefined when absent or unreadable. */
  readonly record: RetentionFloorsRecord | undefined;
  /** `explorer:storage_floors` (the partition manager's), 0 for each table absent. */
  readonly storage: TableNumbers;
}

/**
 * Retention floors (Explorer Plan A PR-2, retentionFloors.ts). Postgres keeps
 * them in two meta rows; the SQLite rollback store keeps none, so nothing is
 * skipped or hidden there and retention stays the pruner's deletes alone.
 */
export interface IExplorerRetentionRepository {
  /**
   * What a writer skips, read inside the window's transaction in one
   * statement: per table max(retention floor, storage floor) and the cutoff
   * published with it, or the storage floors alone while the operator has
   * paused pruning (`explorer:prune_enabled` off: a paused pruner deletes
   * nothing, so nothing is skipped either). Absent or unreadable keys read as
   * 0 (store everything, today's behaviour). SQLite: always zeros.
   */
  readForWrite(): Promise<RetentionWriteView>;
  /** The stored record and storage floors; null when this store keeps no floors (SQLite). */
  readState(): Promise<RetentionState | null>;
  /** Replace `explorer:retention_floors`. ExplorerPruner is its only writer. */
  writeRecord(record: RetentionFloorsRecord): Promise<void>;
}

/* --------------------------- partition maintenance --------------------------- */

/** One child of a partitioned history table as the catalog lists it, detach-pending ones included. */
export interface PartitionChildFacts {
  readonly name: string;
  readonly oid: number;
  readonly relkind: string;
  /** pg_inherits.inhdetachpending: invisible to new snapshots, on its way out. */
  readonly pending: boolean;
  /** From pg_get_expr(relpartbound, 0): never opens the child (amendment A2). */
  readonly bound: PartitionBound | null;
  /** pg_class.reltuples clamped at 0. */
  readonly tuples: number;
  /** age(relfrozenxid) for a plain leaf, else null. */
  readonly xidAge: number | null;
  /** pg_class.reloptions as `name=value` strings, or null. */
  readonly reloptions: readonly string[] | null;
}

/** A relation in public named like a leaf that is NOT a child of its own history table. */
export interface LeafNamedRelation {
  readonly name: string;
  readonly oid: number;
  readonly relkind: string;
  readonly isPartition: boolean;
  /** relname of the table it is a partition of (`<t>_tail` during a copy-back, A3), else null. */
  readonly parent: string | null;
}

/** public.<t> as the catalog describes it. Catalog rows only: reading it locks no table. */
export interface HistoryTableFacts {
  readonly table: ExplorerHistoryTable;
  /** null when public.<t> does not exist. */
  readonly oid: number | null;
  /** 'r' plain, 'p' partitioned parent; null when missing. */
  readonly relkind: string | null;
  readonly isPartition: boolean;
  /** The cutover's `<t>_legacy_range` on public.<t> itself (the amendment A1 selector), else null. */
  readonly legacyRange: { readonly oid: number; readonly validated: boolean } | null;
  /** public.<t>_tail exists: a copy-back is in progress (amendment A3). */
  readonly tailExists: boolean;
  /** relkind 'p' only: its children, detach-pending included. */
  readonly children: readonly PartitionChildFacts[];
}

export interface PartitionCatalog {
  readonly tables: Readonly<Record<ExplorerHistoryTable, HistoryTableFacts>>;
  /** Every leaf-named relation in public that is not attached to its own table. */
  readonly others: readonly LeafNamedRelation[];
}

/** One index of a leaf, structurally (pg_index / pg_am / pg_attribute only, never pg_get_indexdef). */
export interface LeafIndexFacts {
  readonly name: string;
  readonly am: string;
  readonly primary: boolean;
  readonly unique: boolean;
  readonly valid: boolean;
  readonly columns: readonly string[];
  /** Every key column ascending (pg_index.indoption all 0). */
  readonly ascending: boolean;
  readonly hasExpressions: boolean;
  readonly partial: boolean;
  /** The predicate is a single IS NULL test on gas_used (read from pg_index.indpred's node text). */
  readonly gasUsedIsNullPredicate: boolean;
}

/** What the invariants check of one leaf (design §5.2 step 3). */
export interface LeafShapeFacts {
  readonly indexes: readonly LeafIndexFacts[];
  /** attname -> attcompression ('p' pglz, 'l' lz4, '' default) for the columns of PGLZ_COLUMNS. */
  readonly compression: Readonly<Record<string, string>>;
}

/** A leaf after DETACH: what the DROP re-verification reads (design §5.4). */
export interface DetachedLeafFacts {
  readonly oid: number;
  readonly relkind: string;
  readonly isPartition: boolean;
  /** The lowest `block_number < X` limit of its CHECK constraints, or null when none carries one. */
  readonly upperLimit: number | null;
}

export type MaintenanceOutcome<T> = { readonly ran: true; readonly value: T } | { readonly ran: false };

/**
 * DDL and catalog SQL of the partition manager (Explorer Plan A PR-3), on its
 * dedicated session. Every relation name it splices into SQL is checked
 * against the leaf regex or the four table names first.
 */
export interface IPartitionMaintenanceSession {
  currentDatabase(): Promise<string>;
  readCatalog(): Promise<PartitionCatalog>;
  /**
   * C of `<t>_legacy_range` on the plain public.<t>, from its definition.
   * Deparsing a CHECK opens the table (AccessShareLock, verified on 16.14),
   * so this is bounded by a 2 s lock_timeout and only ever runs while a
   * cutover has constrained the table.
   */
  readLegacyRangeLimit(table: ExplorerHistoryTable): Promise<number | null>;
  /** Structural shapes of the given leaves, keyed by oid; lock-free. */
  readLeafShapes(oids: readonly number[]): Promise<Map<number, LeafShapeFacts>>;
  /** One transaction: CREATE ... LIKE, key, indexes, ATTACH (design §1.3). */
  createLeaf(spec: LeafSpec): Promise<void>;
  /**
   * Drop a plain, unattached leaf-named table that stands where a leaf must
   * be created, only if it is empty (design §5.3); re-checked under its lock.
   */
  dropStrayLeaf(name: string): Promise<"dropped" | "not-empty" | "changed">;
  /** A pg_dump session is connected (application_name pg_dump...). */
  dumpSessionActive(): Promise<boolean>;
  /**
   * A transaction older than `olderThanSec` (a prepared one included) holds
   * or awaits a lock on any of `relations` (amendment A2 DETACH pre-check).
   */
  oldLockHolders(relations: readonly string[], olderThanSec: number): Promise<boolean>;
  /** An anti-wraparound vacuum runs on `leaf` (amendment A2 DETACH pre-check). */
  wraparoundVacuumRunning(leaf: string): Promise<boolean>;
  /**
   * Another client backend of this database has a transaction older than
   * `olderThanSec`, or a prepared transaction is that old (amendment A2
   * FINALIZE pre-check: FINALIZE waits for every older snapshot).
   */
  oldTransactions(olderThanSec: number): Promise<boolean>;
  /**
   * DETACH ... CONCURRENTLY, each statement its own autocommit query.
   * 'pending' when its wait was cut short after phase 1 (the leaf stays
   * detach-pending and FINALIZE completes it).
   */
  detachConcurrently(table: ExplorerHistoryTable, leaf: string): Promise<"detached" | "pending">;
  /** DETACH ... FINALIZE under lock_timeout 30 s / statement_timeout 60 s (amendment A2). */
  finalizeDetach(table: ExplorerHistoryTable, leaf: string): Promise<"detached" | "timeout">;
  /** The detached leaf's catalog facts, or null when no such relation exists. */
  detachedLeafFacts(name: string): Promise<DetachedLeafFacts | null>;
  /**
   * DROP a detached leaf in one transaction that re-verifies, under the
   * table's own ACCESS EXCLUSIVE lock (lock_timeout 2 s): the drop-guard
   * name, relkind 'r', not a partition, and a CHECK upper limit at most
   * `maxUpperLimit` (the storage floor).
   */
  dropDetachedLeaf(name: string, maxUpperLimit: number): Promise<"dropped" | "refused" | "timeout">;
  /**
   * The stale-CHECK guard's drop (amendment A1): LOCK TABLE ONLY public.<t>
   * (lock_timeout 4 s), re-check on the locked relation that it is still
   * `expectedOid`, plain, not a partition and carries `<t>_legacy_range`,
   * then ALTER TABLE ONLY ... DROP CONSTRAINT; otherwise roll back.
   */
  dropLegacyRange(table: ExplorerHistoryTable, expectedOid: number): Promise<"dropped" | "changed" | "timeout">;
  /**
   * Bytes per attached, not detach-pending leaf of the given partitioned
   * tables, keyed by leaf name. The only size call in backend/src (A2): it
   * opens each leaf, so it runs only here, after the session's DDL, under a
   * 2 s lock_timeout.
   */
  leafSizes(tables: readonly ExplorerHistoryTable[]): Promise<Map<string, number>>;
}

/** The partition manager's seam to Postgres (absent on the SQLite rollback store). */
export interface IExplorerPartitionAdmin {
  /**
   * Run `fn` on a dedicated session (application_name nest-explorer-partmaint)
   * holding the manager's single-instance advisory lock; `{ ran: false }`
   * when another session holds that lock. The session is discarded after.
   */
  withMaintenance<T>(fn: (session: IPartitionMaintenanceSession) => Promise<T>): Promise<MaintenanceOutcome<T>>;
}

export interface IExplorerRepositories {
  readonly blocks: IBlockRepository;
  readonly gaps: IExplorerGapRepository;
  readonly retention: IExplorerRetentionRepository;
  /**
   * Partition maintenance (Explorer Plan A PR-3): Postgres only; the SQLite
   * rollback store leaves it undefined.
   */
  readonly partitions?: IExplorerPartitionAdmin;
  readonly transactions: ITransactionRepository;
  readonly logs: ILogRepository;
  readonly tokenTransfers: ITokenTransferRepository;
  readonly nft: INftRepository;
  readonly nftMarket: INftMarketRepository;
  readonly nativeTransfers: INativeTransferRepository;
  readonly contractCreations: IContractCreationRepository;
  readonly relationships: IRelationshipRepository;
  readonly addresses: IAddressRepository;
  readonly labels: ILabelRepository;
  readonly meta: IExplorerMeta;
  /**
   * Run `fn` inside a single transaction, batching many per-repo writes into one
   * commit. `fn` receives a transaction-bound repository set (`tx`) whose writes
   * all land on the same connection/transaction — use `tx.blocks`, `tx.transactions`,
   * etc. inside, not the outer repos.
   *
   * IMPORTANT (SQLite backend): `fn` must only perform DB operations — do not
   * `await` slow work (RPC/IO) inside it, because SQLite shares one connection and
   * a long await would leave the write lock open across other work.
   */
  transaction<T>(fn: (tx: IExplorerRepositories) => Promise<T>): Promise<T>;
}
