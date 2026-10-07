/**
 * Nest Explorer — frontend API types. Mirror the backend `/api/explorer` shapes.
 * Graph types are the shared contract reused by Nest Maps.
 */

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

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "UNKNOWN";

export interface LabelDto {
  name: string;
  category: string;
  confidence: number;
  source?: string;
  evidence?: string | null;
}

export interface EntityRef {
  address: string;
  entityType: EntityType;
  displayName: string | null;
  labels: LabelDto[];
}

export interface Paginated<T> {
  items: T[];
  cursor?: number;
  /**
   * Opaque composite cursor (`"<block>:<index>"`) served by transaction
   * and transfer listings (txIndex / logIndex). Prefer it over the legacy
   * `cursor`: the bare block number skips the rest of a busy block when one
   * block holds more rows than a page. Optional: older backends omit it.
   */
  nextCursor?: string;
}

export interface BlockSummary {
  number: number;
  hash: string;
  ts: number;
  txCount: number;
  gasUsed: string;
  gasLimit: string;
  baseFee: string | null;
  nativeValue: string;
  tokenTransferCount: number;
  contractDeployments: number;
  failedTxCount: number;
  miner: string | null;
}

export interface TxSummary {
  hash: string;
  blockNumber: number;
  ts: number;
  from: string;
  to: string | null;
  createdContract: string | null;
  value: string;
  fee: string | null;
  status: number | null;
  methodName: string | null;
  methodSelector: string | null;
  category: string | null;
  tokenTransferCount: number;
}

export interface HealthResponse {
  chainId: number;
  chainHead: number | null;
  indexedBlock: number | null;
  lag: number | null;
  lastIndexedTs: number | null;
  decoderVersion: number;
  blockCount: number;
  transactionCount: number;
  flags: Record<string, boolean>;
}

export interface OverviewResponse {
  network: {
    chainId: number;
    nativeSymbol: string;
    latestBlock: number | null;
    chainHead: number | null;
    indexerLag: number | null;
    avgBlockTime: number | null;
    transactions24h: number | null;
    tokenTransfers24h: number | null;
    totalTransactions: number;
    totalBlocks: number;
  };
  indexer: {
    indexedBlock: number | null;
    chainHead: number | null;
    lag: number | null;
    lastIndexedTs: number | null;
    decoderVersion: number;
  };
  latestBlocks: BlockSummary[];
  latestTransactions: TxSummary[];
}

export interface BlockDetailResponse {
  block: BlockSummary & { entity: { type: EntityType; subtype: string | null; displayName: string | null } };
  transactions: TxSummary[];
  categoryDistribution: Record<string, number>;
}

export interface StoredLogDto {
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
  decoded: unknown;
  decoder: string | null;
}

export interface TransferDto {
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
  isMint: boolean;
  isBurn: boolean;
}

export interface NativeTransferDto {
  txHash: string;
  blockNumber: number;
  ts: number;
  from: string;
  to: string;
  value: string;
  isInternal: number;
}

export interface TxDetailResponse {
  transaction: TxSummary & {
    blockHash: string | null;
    txIndex: number;
    nonce: number | null;
    gas: string | null;
    gasPrice: string | null;
    maxFee: string | null;
    maxPriorityFee: string | null;
    txType: number | null;
    input: string;
    gasUsed: string | null;
    effectiveGasPrice: string | null;
    logCount: number;
    /** Indexed revert reason for failed txs. Optional: older backends omit it. */
    error?: string | null;
    entityFrom: EntityRef;
    entityTo: EntityRef | null;
  };
  logs: StoredLogDto[];
  tokenTransfers: TransferDto[];
  nativeTransfer: NativeTransferDto | null;
  relatedEntities: EntityRef[];
}

export interface AddressBackfillStatus {
  status: "idle" | "pending" | "running" | "complete" | "failed" | "unavailable";
  txsFound: number;
  blocksTotal: number;
  blocksDone: number;
  error?: string;
}

export interface AddressDetail {
  address: string;
  entityType: EntityType;
  entitySubtype: string | null;
  displayName: string | null;
  labels: LabelDto[];
  riskLevel: RiskLevel;
  isContract: boolean;
  nativeSymbol: string;
  nativeBalance: string | null;
  /**
   * USD value of `nativeBalance` at the current native price. Optional:
   * older backends omit it; null when the chain has no priced native pool.
   */
  nativeUsd?: number | null;
  firstSeenTs: number | null;
  lastSeenTs: number | null;
  transactionCount: number;
  uniqueCounterparties: number;
  createdContracts: number;
  creation: {
    address: string;
    creator: string;
    txHash: string;
    blockNumber: number;
    ts: number;
  } | null;
  backfill?: AddressBackfillStatus;
}

export interface AddressTokenBalance {
  tokenAddress: string;
  symbol: string;
  name: string;
  balance: string;
  decimals: number;
  priceUsd: number | null;
  image: string | null;
}

export interface AddressTokensResponse {
  tokens: AddressTokenBalance[];
  total: number;
}

/**
 * An NFT owned by an address (SHARED DTO CONTRACT — additive changes only).
 * `imageUrl` is the resolved, display-ready URL (ipfs:// already rewritten to
 * the gateway, per lib/token-logo.ts conventions) or null when unresolved.
 * ERC-1155 holdings carry `standard: "erc1155"` plus the fungible `amount`;
 * ERC-721 items omit `amount`.
 */
export interface NftItem {
  contract: string;
  tokenId: string;
  /** Optional for deploy-skew: backends predating ERC-1155 omit it — treat absent as "erc721". */
  standard?: "erc721" | "erc1155";
  name: string | null;
  symbol: string | null;
  tokenUri: string | null;
  imageUrl: string | null;
  acquiredTs: number | null;
  /** Quantity held — present on erc1155 items only (uint256 decimal string). */
  amount?: string;
}

/** GET /explorer/addresses/:address/nfts */
export interface AddressNftsResponse {
  items: NftItem[];
  total: number;
}

/**
 * GET /explorer/nft-collections/:address — NFT collection overview.
 * 404s (→ null) for non-collections and on backends that predate the endpoint,
 * so callers must treat null as "render as ERC-20".
 */
export interface NftCollectionDetail {
  contract: string;
  name: string | null;
  symbol: string | null;
  /** Which standard the contract indexes as. Optional: older backends omit it (ERC-721 era). */
  standard?: "erc721" | "erc1155";
  holderCount: number;
  tokenCount: number;
  transferCount: number;
}

/** One ERC-721 transfer (GET /explorer/nft-collections/:address/transfers). */
export interface NftTransferDto {
  txHash: string;
  logIndex: number;
  blockNumber: number;
  ts: number;
  contract: string;
  tokenId: string;
  from: string;
  to: string;
  standard: "erc721";
  isMint: boolean;
  isBurn: boolean;
}

export interface Counterparty {
  address: string;
  interactions: number;
  sent: number;
  received: number;
  valueSent: string;
  valueReceived: string;
  firstTs: number;
  lastTs: number;
  tokenTransfers: number;
  entity: EntityRef;
  strength: number;
}

export interface TokenDetail {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  totalSupply: string;
  logoUrl: string | null;
  firstSeenBlock: number;
  deployer: string | null;
  deploymentTx: string | null;
  /** Creation provenance (launch row or contract_creations). Optional: older backends omit them. */
  creationBlock?: number | null;
  creationTs?: number | null;
  transferCount: number;
  holderCount: number;
  pools: Array<{ address: string; token0: string; token1: string; version: string; factory: string }>;
  labels: LabelDto[];
  entityType: "TOKEN";
}

export interface HolderRow {
  address: string;
  balance: string;
  share: number | null;
  entity: EntityRef;
}

export interface HoldersResponse {
  holders: HolderRow[];
  total: number;
  /** True positive-balance holder count (not just the returned page). */
  holderCount?: number;
  totalSupply: string | null;
  decimals: number | null;
}

export interface ContractDetail {
  address: string;
  entityType: EntityType;
  creator: string | null;
  creationTx: string | null;
  creationBlock: number | null;
  bytecodeHash: string | null;
  isProxy: boolean;
  implementation: string | null;
  tokenStandard: string | null;
  isPool: boolean;
  labels: LabelDto[];
  verified: boolean;
  transactionCount: number;
}

export interface PoolDetail {
  address: string;
  version: string;
  factory: string;
  createdBlock: number;
  token0: { address: string; symbol: string | null; name: string | null; decimals: number | null };
  token1: { address: string; symbol: string | null; name: string | null; decimals: number | null };
  reserve0: string;
  reserve1: string;
  labels: LabelDto[];
}

export interface SearchResult {
  type: "transaction" | "block" | "address" | "token" | "contract" | "pool";
  hash?: string;
  number?: number;
  address?: string;
  chainId?: number;
  entityType?: EntityType;
  displayName?: string | null;
  symbol?: string;
  name?: string;
}

export interface SearchResponse {
  results: SearchResult[];
}

/* ------------------------- Shared graph contract ------------------------- */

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
  type:
    | "NATIVE_TRANSFER"
    | "TOKEN_TRANSFER"
    | "CONTRACT_CALL"
    | "SWAP"
    | "LIQUIDITY"
    | "DEPLOYMENT"
    | "FUNDING"
    | "UNKNOWN";
  transactionCount: number;
  firstSeen?: string;
  lastSeen?: string;
  valueUsd?: string;
  tokenAddresses?: string[];
  strength?: number;
}

export type BundleReason = "early_buy" | "shared_funding" | "both";

export interface BundleCluster {
  id: string;
  reason: BundleReason;
  members: string[];
  sharedFunder?: string;
  /** Unix seconds from backend. */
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
  appliedFilters: { direction?: string; maxNodes?: number; minInteractions?: number };
  bundles?: BundleCluster[];
  bundledWith?: Record<string, string[]>;
}
