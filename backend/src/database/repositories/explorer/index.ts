import type { Database } from "../../Database";
import { AddressRepository } from "./AddressRepository";
import { BlockRepository } from "./BlockRepository";
import { ContractCreationRepository } from "./ContractCreationRepository";
import { LabelRepository } from "./LabelRepository";
import { LogRepository } from "./LogRepository";
import { NativeTransferRepository } from "./NativeTransferRepository";
import { NftMarketRepository } from "./NftMarketRepository";
import { NftRepository } from "./NftRepository";
import { RelationshipRepository } from "./RelationshipRepository";
import { TokenTransferRepository } from "./TokenTransferRepository";
import { TransactionRepository } from "./TransactionRepository";

export {
  AddressRepository,
  BlockRepository,
  ContractCreationRepository,
  LabelRepository,
  LogRepository,
  NativeTransferRepository,
  NftMarketRepository,
  NftRepository,
  RelationshipRepository,
  TokenTransferRepository,
  TransactionRepository,
};
export { NFT_BURN_ADDRESSES, aggregate1155Deltas, coalesceNftOwnership } from "./NftRepository";
export type {
  Nft1155ApplyResult,
  Nft1155Delta,
  Nft1155LogRow,
  NftCollectionStats,
  NftTransferLogRow,
} from "./NftRepository";
export type { TxDirection, TxReceiptData } from "./TransactionRepository";
export { META_BALANCES_COVERED_FROM, META_EXPLORER_DELTA_FLOOR_BLOCK } from "./IExplorerRepositories";
export { BalanceDeltaAccumulator, mergeBalanceDeltas, parseDeltaFloor } from "./balanceDeltas";
export type { BalanceDelta, TransferAmount } from "./balanceDeltas";
export {
  EXPLORER_HISTORY_TABLES,
  META_EXPLORER_LEGACY_PREFIX,
  META_EXPLORER_PRUNE_ENABLED,
  META_EXPLORER_RETENTION_FLOORS,
  META_EXPLORER_STORAGE_FLOORS,
  OPEN_WRITE_VIEW,
  RETENTION_WRITE_VIEW_KEYS,
  ZERO_TABLE_NUMBERS,
  isExplorerPruneEnabled,
  lengthenedTables,
  lowerForPolicy,
  mergePublish,
  parseLegacyLo,
  parseRetentionFloors,
  parseStorageFloors,
  retentionCutoff,
  retentionWindowSeconds,
  sameRecord,
  samePolicy,
  serializeRetentionFloors,
  writeViewFromMeta,
  writeViewOf,
} from "./retentionFloors";
export type {
  ComputedFloor,
  ExplorerHistoryTable,
  RetentionFloorsRecord,
  RetentionPolicy,
  RetentionWriteView,
  TableNumbers,
} from "./retentionFloors";
export {
  classifyPartitionWriteError,
  isPartitionGateError,
  LegacyRangeViolation,
  MissingPartitionError,
} from "./partitionErrors";
export type { PartitionGateError } from "./partitionErrors";
export {
  assertLeafName,
  baseLeafName,
  checkUpperLimits,
  EXPLORER_PARTITION_BLOCKS,
  LEAF_INDEXES,
  LEAF_NAME_RE,
  LEAF_RELOPTIONS,
  leafCreationStatements,
  legacyLeafName,
  legacyRangeName,
  MAX_LEAF_INDEX,
  parseLeafName,
  PGLZ_COLUMNS,
  regularLeafName,
  regularLeafRange,
  tailTableName,
} from "./partitionLayout";
export type { LeafIndexSpec, LeafKind, LeafSpec, ParsedLeafName } from "./partitionLayout";
export type {
  DetachedLeafFacts,
  HistoryTableFacts,
  IExplorerPartitionAdmin,
  IPartitionMaintenanceSession,
  LeafIndexFacts,
  LeafNamedRelation,
  LeafShapeFacts,
  MaintenanceOutcome,
  PartitionCatalog,
  PartitionChildFacts,
} from "./IExplorerRepositories";
export type {
  IExplorerRepositories,
  IExplorerRetentionRepository,
  RetentionState,
  IExplorerMeta,
  IBlockRepository,
  ITransactionRepository,
  ILogRepository,
  ITokenTransferRepository,
  INftRepository,
  INftMarketRepository,
  INativeTransferRepository,
  IContractCreationRepository,
  IRelationshipRepository,
  IAddressRepository,
  ILabelRepository,
  BlockWindowCounts,
  BlockedBlock,
  BlockedBlockSummary,
  NftHolderDistribution,
  NftLeaderboardRow,
  NftLeaderboardSort,
  NftSaleAggregates,
  NftSaleCursor,
  NftVenueCount,
  RelTxAgg,
  RelTransferAgg,
} from "./IExplorerRepositories";
export { createSqliteExplorerAdapter } from "./SqliteExplorerAdapter";
export { createPgExplorerRepositories } from "./PgExplorerRepositories";

/** The set of repositories that back Nest Explorer + Nest Maps. */
export interface ExplorerRepositories {
  readonly blocks: BlockRepository;
  readonly transactions: TransactionRepository;
  readonly logs: LogRepository;
  readonly tokenTransfers: TokenTransferRepository;
  readonly nft: NftRepository;
  readonly nftMarket: NftMarketRepository;
  readonly nativeTransfers: NativeTransferRepository;
  readonly contractCreations: ContractCreationRepository;
  readonly relationships: RelationshipRepository;
  readonly addresses: AddressRepository;
  readonly labels: LabelRepository;
  /**
   * Run `fn` inside a single SQLite transaction. Lets a caller batch many
   * per-repository writes (each of which is itself a small transaction) into one
   * commit — better-sqlite3 nests these via savepoints. This collapses a block
   * window's ~7-writes-per-block into a single write-lock acquisition, which is
   * what lets the explorer core indexer keep pace with the head now that it runs
   * as its own process contending with the DEX indexer for the WAL writer lock.
   */
  readonly transaction: <T>(fn: () => T) => T;
}

/** Construct the explorer repository set from a Database. */
export function createExplorerRepositories(database: Database): ExplorerRepositories {
  const db = database.db;
  // Pre-built generic transaction wrapper. Calling it runs `fn` in a transaction;
  // if already inside one (e.g. a repo's own upsertMany transaction), better-sqlite3
  // transparently uses a SAVEPOINT, so nesting is safe.
  const runInTx = db.transaction((fn: () => unknown): unknown => fn());
  return {
    blocks: new BlockRepository(db),
    transactions: new TransactionRepository(db),
    logs: new LogRepository(db),
    tokenTransfers: new TokenTransferRepository(db),
    nft: new NftRepository(db),
    nftMarket: new NftMarketRepository(db),
    nativeTransfers: new NativeTransferRepository(db),
    contractCreations: new ContractCreationRepository(db),
    relationships: new RelationshipRepository(db),
    addresses: new AddressRepository(db),
    labels: new LabelRepository(db),
    transaction: <T>(fn: () => T): T => runInTx(fn) as T,
  };
}
