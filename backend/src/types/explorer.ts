/**
 * Nest Explorer — normalized blockchain domain models.
 *
 * These are the shared, chain-agnostic entities the explorer read services and
 * Nest Maps both consume. Big integers are stored as decimal strings; addresses
 * are lowercased. Nothing here depends on ethers so the pipeline stays swappable.
 */

/** Canonical entity classification for an address. */
export type EntityType =
  | "WALLET"
  | "CONTRACT"
  | "TOKEN"
  | "LIQUIDITY_POOL"
  | "ROUTER"
  | "BRIDGE"
  | "EXCHANGE"
  | "TREASURY"
  | "DEPLOYER"
  | "BURN"
  | "MULTISIG"
  | "PROXY"
  | "IMPLEMENTATION"
  | "FACTORY"
  | "PROTOCOL"
  | "UNKNOWN";

export interface StoredBlock {
  number: number;
  hash: string;
  parentHash: string | null;
  ts: number;
  miner: string | null;
  gasUsed: string;
  gasLimit: string;
  baseFee: string | null;
  txCount: number;
  nativeValue: string;
  tokenTransferCount: number;
  contractDeployments: number;
  failedTxCount: number;
  indexedAt: number;
}

export interface StoredTransaction {
  hash: string;
  blockNumber: number;
  blockHash: string | null;
  ts: number;
  txIndex: number;
  from: string;
  to: string | null;
  createdContract: string | null;
  nonce: number | null;
  value: string;
  gas: string | null;
  gasPrice: string | null;
  maxFee: string | null;
  maxPriorityFee: string | null;
  txType: number | null;
  input: string;
  methodSelector: string | null;
  methodName: string | null;
  status: number | null;
  gasUsed: string | null;
  effectiveGasPrice: string | null;
  fee: string | null;
  logCount: number;
  tokenTransferCount: number;
  category: string | null;
  error: string | null;
}

export interface StoredLog {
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
  eventName: string | null;
  decoded: string | null;
  decoder: string | null;
}

export interface StoredTokenTransfer {
  chainId: number;
  txHash: string;
  logIndex: number;
  blockNumber: number;
  ts: number;
  token: string;
  from: string;
  to: string;
  amount: string;
  decimals: number | null;
  symbol: string | null;
  name: string | null;
  isMint: number;
  isBurn: number;
}

/** One decoded ERC-721 Transfer (4-topic Transfer log; tokenId is a decimal string). */
export interface StoredNftTransfer {
  txHash: string;
  logIndex: number;
  blockNumber: number;
  ts: number;
  contract: string;
  tokenId: string;
  from: string;
  to: string;
}

/**
 * Current ownership row for one (contract, tokenId), maintained latest-wins by
 * (block, logIndex). A burned token's owner is the burn address (honest data).
 * Metadata columns are filled lazily on read (tokenURI resolution) and cached.
 */
export interface StoredNftToken {
  contract: string;
  tokenId: string;
  owner: string;
  lastBlock: number;
  lastLogIndex: number;
  lastTs: number;
  tokenUri: string | null;
  imageUrl: string | null;
  metadataFetchedTs: number | null;
}

/**
 * One decoded ERC-1155 transfer leg. A TransferSingle log yields exactly one
 * row (transferIndex 0); a TransferBatch expands to one row per (id, value)
 * pair, with transferIndex preserving the in-log position so the
 * (txHash, logIndex, transferIndex) PK stays unique. amount is a uint256
 * decimal string — 1155 amounts are fungible quantities, never floats.
 */
export interface StoredNft1155Transfer {
  txHash: string;
  logIndex: number;
  transferIndex: number;
  blockNumber: number;
  ts: number;
  contract: string;
  tokenId: string;
  from: string;
  to: string;
  amount: string;
}

/**
 * Materialized ERC-1155 balance for one (contract, tokenId, owner). Unlike
 * nft_tokens (latest-wins ownership), these rows are maintained ADDITIVELY:
 * each genuinely-new transfer leg applies a +/- delta exactly once, so the
 * stored amount is a raw signed sum that is order-independent (backward
 * backfill chunks may drive it transiently negative until the matching mint
 * lands). Read paths clamp negatives to "0" and hide non-positive holdings.
 * last* track the newest transfer that touched the balance (gallery ordering).
 * tokenUri/imageUrl/metadataFetchedTs are read via a join from the per-token
 * nft_1155_tokens metadata cache (written once per token, not per owner).
 */
export interface StoredNft1155Balance {
  contract: string;
  tokenId: string;
  owner: string;
  amount: string;
  lastBlock: number;
  lastLogIndex: number;
  lastTs: number;
  tokenUri: string | null;
  imageUrl: string | null;
  metadataFetchedTs: number | null;
}

export interface StoredNativeTransfer {
  txHash: string;
  blockNumber: number;
  ts: number;
  from: string;
  to: string;
  value: string;
  isInternal: number;
}

/* ------------------------------- NFT market ------------------------------- */

/** Sale classification — deliberately NEVER blended in any aggregate. */
export type NftSaleKind = "sale" | "amm_swap" | "mint";

export type NftStandard = "erc721" | "erc1155";

/**
 * One canonical normalized NFT sale (nft_sales row). Venue fills yield one row
 * per NFT leg — (txHash, logIndex) locate the fill event, fillIndex the leg;
 * fallback-matched and mint rows reuse the underlying transfer's logIndex with
 * fillIndex 0. priceRaw is exact raw `currency` units (uint256 decimal string;
 * currency null = native); priceNative is the app-level valuation and stays
 * null when honestly unpriceable — the row is kept either way.
 */
export interface StoredNftSale {
  txHash: string;
  logIndex: number;
  fillIndex: number;
  blockNumber: number;
  ts: number;
  contract: string;
  tokenId: string;
  standard: NftStandard;
  /** ERC-1155 quantity ("1" for ERC-721). */
  amount: string;
  buyer: string;
  seller: string;
  /** venueRegistry slug, or "unattributed" for fallback-matched rows. */
  venue: string;
  kind: NftSaleKind;
  /** ERC-20 currency address, or null for the native asset. */
  currency: string | null;
  priceRaw: string;
  /**
   * Native valuation (NftSaleNormalizer.valueNative): native and WETH 1:1, a
   * stablecoin known by address at the native/USD rate in force at its block,
   * null for any other ERC-20 or when that rate is unknown.
   */
  priceNative: number | null;
}

/** One nft_collection_stats row (see schema for field semantics). */
export interface NftCollectionWindowStats {
  contract: string;
  windowSec: number;
  saleCount: number;
  volumeNative: number;
  ammCount: number;
  ammVolumeNative: number;
  uniqueBuyers: number;
  uniqueSellers: number;
  medianNative: number | null;
  floorNative: number | null;
  /** ALWAYS labels floorNative; the two are null together. */
  floorSource: "listing" | "last_sale" | null;
  holders: number;
  top10Share: number | null;
  washScore: number;
  /** JSON array of fired wash-detector names. */
  washReasons: string;
  computedTs: number;
}

/** One nft_collections registry row (maintained by NftStatsJob). */
export interface StoredNftCollection {
  contract: string;
  name: string | null;
  symbol: string | null;
  standard: NftStandard | null;
  holderCount: number;
  lifetimeSales: number;
  firstSaleTs: number | null;
  lastActivityTs: number | null;
  updatedTs: number;
  /** Display cover — first sane token image the image job saw. Display only. */
  coverImage: string | null;
}

export interface StoredContractCreation {
  address: string;
  creator: string;
  txHash: string;
  blockNumber: number;
  ts: number;
  bytecodeHash: string | null;
  isProxy: number;
  implementation: string | null;
}

export interface AddressRelationship {
  src: string;
  dst: string;
  firstTs: number;
  lastTs: number;
  txCount: number;
  successCount: number;
  failCount: number;
  nativeValue: string;
  tokenTransferCount: number;
  contractCalls: number;
}

export interface AddressStat {
  address: string;
  firstSeenTs: number;
  lastSeenTs: number;
  firstSeenBlock: number;
  lastSeenBlock: number;
  sentCount: number;
  recvCount: number;
  isContract: number;
  createdContracts: number;
}

export interface EntityLabel {
  id?: number;
  chainId: number;
  address: string;
  name: string;
  category: string;
  source: string;
  confidence: number;
  isPublic: number;
  origin: "manual" | "automatic";
  evidence: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AddressEntity {
  address: string;
  chainId: number;
  entityType: EntityType;
  entitySubtype: string | null;
  displayName: string | null;
  confidence: number;
  source: string;
  createdAt: number;
  updatedAt: number;
}

/* ------------------------------------------------------------------ *
 * Transport-agnostic chain shapes (subset of what an RPC returns).    *
 * Keeps IChainClient free of ethers-specific types.                   *
 * ------------------------------------------------------------------ */

export interface RpcTransaction {
  hash: string;
  from: string;
  to: string | null;
  value: bigint;
  nonce: number;
  gasLimit: bigint;
  gasPrice: bigint | null;
  maxFeePerGas: bigint | null;
  maxPriorityFeePerGas: bigint | null;
  type: number | null;
  data: string;
  index: number;
}

export interface RpcBlock {
  number: number;
  hash: string;
  parentHash: string | null;
  timestamp: number;
  miner: string | null;
  gasUsed: bigint;
  gasLimit: bigint;
  baseFeePerGas: bigint | null;
  transactions: RpcTransaction[];
}

export interface RpcReceiptLog {
  address: string;
  topics: string[];
  data: string;
  index: number;
}

export interface RpcReceipt {
  hash: string;
  blockNumber?: number;
  status: number | null;
  /** null when the receipt was synthesized from range logs (gas unknown). */
  gasUsed: bigint | null;
  effectiveGasPrice: bigint | null;
  contractAddress: string | null;
  logs: RpcReceiptLog[];
}

/* ------------------------------------------------------------------ *
 * Shared graph contract (Explorer + Nest Maps).                       *
 * ------------------------------------------------------------------ */

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "UNKNOWN";

export type GraphEdgeType =
  | "NATIVE_TRANSFER"
  | "TOKEN_TRANSFER"
  | "CONTRACT_CALL"
  | "SWAP"
  | "LIQUIDITY"
  | "DEPLOYMENT"
  | "FUNDING"
  | "UNKNOWN";

export interface GraphNode {
  id: string;
  chainId: number;
  address: string;
  type: EntityType;
  label?: string;
  symbol?: string;
  name?: string;
  iconUrl?: string;
  riskLevel?: RiskLevel;
  metrics?: {
    balanceUsd?: string;
    transactionCount?: number;
    interactionCount?: number;
    holderPercentage?: number;
  };
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  direction: "OUTBOUND" | "INBOUND" | "BIDIRECTIONAL";
  type: GraphEdgeType;
  transactionCount: number;
  firstSeen?: string;
  lastSeen?: string;
  valueUsd?: string;
  tokenAddresses?: string[];
  /** Interaction strength (0..1). NOT a claim of common ownership. */
  strength?: number;
}

export interface GraphFilters {
  direction?: "in" | "out" | "all";
  maxNodes?: number;
  minInteractions?: number;
}

export type BundleReason = "early_buy" | "shared_funding" | "both";

export interface BundleCluster {
  id: string;
  reason: BundleReason;
  members: string[];
  sharedFunder?: string;
  /** Unix seconds */
  windowStart?: number;
  windowEnd?: number;
  label?: string;
}

export interface ExplorerGraphResponse {
  rootNode: GraphNode;
  nodes: GraphNode[];
  edges: GraphEdge[];
  cursor?: string;
  truncated: boolean;
  appliedFilters: GraphFilters;
  /** Present on token bubble maps when bundling analysis runs. */
  bundles?: BundleCluster[];
  /** address → peer addresses sharing a bundle cluster. */
  bundledWith?: Record<string, string[]>;
}
